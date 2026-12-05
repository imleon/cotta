//! A machine this app reaches directly: its daemon listens with TLS on the address the user gave, after they ran the
//! command this app shows (with a one-time code) on the machine. Pairing proves the code both ways, bound to the
//! certificate; from then on every request goes only to that certificate. When the machine stops answering, the user's
//! account may say where it is now: the address is only a hint, the pinned certificate still decides.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Sha256;
use tokio::sync::{mpsc, watch};

use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::identity::ClientIdentity;
use crate::machine::MachineHandle;
use crate::state::{MachineAction, MachineState};

pub const DEFAULT_PORT: u16 = 3443;
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const PAIR_POLL: Duration = Duration::from_secs(5);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];
/// A code is shown for 25 of its 30 minutes, so one the user just copied still works on the machine.
const CODE_SHOWN_MS: i64 = 25 * 60 * 1000;
/// Asking the account where the machine is now, at most this often.
const LOCATE_INTERVAL: Duration = Duration::from_secs(15);

/// What this app keeps once paired: the certificate and machine key it pins.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectPin {
    pub certificate_fingerprint: String,
    pub machine_public_key: String,
    pub machine_fingerprint: String,
    pub machine_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCode {
    pub code: String,
    pub created_at_ms: i64,
}

/// A direct machine as saved: where it was last reached, its name (its host name, or its name in the account), and
/// before pairing the code shown (kept across restarts).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDirect {
    pub id: String,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<DirectPin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingCode>,
}

impl SavedDirect {
    /// `host` or `host:port`, as the user would type it.
    pub fn address(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == DEFAULT_PORT {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }

    pub fn label(&self) -> String {
        self.name.clone().unwrap_or_else(|| self.address())
    }
}

/// `host` or `host:port` (IPv6 as `[addr]:port`), as the user typed it; None when it is not one.
pub fn parse_address(input: &str) -> Option<(String, u16)> {
    let text = input.trim();
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        if host.is_empty() || !host.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        let port = match after.strip_prefix(':') {
            Some(port) => Some(port),
            None if after.is_empty() => None,
            None => return None,
        };
        (host, port)
    } else {
        let (host, port) = match text.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (text, None),
        };
        if host.is_empty() || !host.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
            return None;
        }
        (host, port)
    };
    if host.starts_with('-') {
        return None;
    }
    let port = match port {
        None => DEFAULT_PORT,
        Some(p) if !p.is_empty() && p.len() <= 5 && p.chars().all(|c| c.is_ascii_digit()) => p.parse::<u16>().ok().filter(|p| *p > 0)?,
        Some(_) => return None,
    };
    Some((host.to_owned(), port))
}

pub fn origin(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("https://[{host}]:{port}")
    } else {
        format!("https://{host}:{port}")
    }
}

/// A fresh pairing code: 16 random bytes, base64url (never starting with `-`, which reads as an option).
pub fn new_code() -> String {
    loop {
        let code = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
        if !code.starts_with('-') {
            return code;
        }
    }
}

/// What the user runs on the machine: the install command with the connection (when there is a release to install),
/// and `cotta connect` for a machine that has Cotta.
pub fn commands(release: Option<&str>, host: &str, port: u16, code: &str) -> (Option<String>, String) {
    let args = format!("--connect {host} --port {port} --pair {code}");
    let install = release
        .map(|v| format!("curl -fsSL https://github.com/imleon/cotta/releases/download/v{v}/install.sh | sh -s -- --version {v} {args}"));
    (install, format!("cotta connect --listen {host} --port {port} --pair {code}"))
}

/// The text each side proves with the code (`directPairProofText`).
pub fn proof_text(role: &str, certificate: &str, client_public_key: &str, nonce: &str, machine_public_key: Option<&str>) -> String {
    let mut parts = vec!["cotta-direct-pair:v1", role, certificate, client_public_key, nonce];
    if role == "daemon" {
        parts.push(machine_public_key.unwrap_or_default());
    }
    parts.join("\n")
}

fn hmac(code: &str, text: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(code.as_bytes()).expect("any key length");
    mac.update(text.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub enum Paired {
    Yes {
        pin: DirectPin,
        name: Option<String>,
    },
    /// The machine isn't listening with the code yet: try again.
    NotYet,
    Refused(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairAnswer {
    machine: PairMachine,
    proof: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairMachine {
    machine_id: Option<String>,
    public_key: String,
    fingerprint: String,
    #[serde(default)]
    name: Option<String>,
}

/// Pairs with the code: the client's proof out, the daemon's proof checked, both bound to the certificate seen.
pub async fn pair(host: &str, port: u16, code: &str, identity: &ClientIdentity, client_name: &str) -> Paired {
    let origin = origin(host, port);
    let Ok(certificate) = crate::pin::peer_fingerprint(&origin).await else {
        return Paired::NotYet;
    };
    let nonce = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
    let proof = hmac(code, &proof_text("client", &certificate, &identity.public_key, &nonce, None));
    let response = crate::pin::pinned(&certificate)
        .post(format!("{origin}/api/v2/auth/direct/pair"))
        .json(&json!({ "publicKey": identity.public_key, "name": client_name, "nonce": nonce, "proof": proof }))
        .timeout(Duration::from_secs(8))
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(error) if error.is_timeout() || error.is_connect() && !is_tls(&error) => return Paired::NotYet,
        // It answered a moment ago, with this certificate: a failure now isn't the machine still starting.
        Err(error) => return Paired::Refused(format!("Cotta could not talk to the machine securely: {}", innermost(&error))),
    };
    // Not the code (yet): the command hasn't run, or ran with another code. Kept trying until the user acts.
    if matches!(response.status().as_u16(), 401 | 404 | 429) {
        return Paired::NotYet;
    }
    if !response.status().is_success() {
        return Paired::Refused(format!("The machine refused pairing ({}).", response.status().as_u16()));
    }
    let Ok(answer) = response.json::<PairAnswer>().await else {
        return Paired::Refused("The machine answered pairing with something unexpected.".to_owned());
    };
    let expected = hmac(
        code,
        &proof_text(
            "daemon",
            &certificate,
            &identity.public_key,
            &nonce,
            Some(&answer.machine.public_key),
        ),
    );
    if answer.proof != expected {
        return Paired::Refused("The machine didn't prove the pairing code: it isn't the one you ran the command on.".to_owned());
    }
    Paired::Yes {
        pin: DirectPin {
            certificate_fingerprint: certificate,
            machine_public_key: answer.machine.public_key,
            machine_fingerprint: answer.machine.fingerprint,
            machine_id: answer.machine.machine_id,
        },
        name: answer.machine.name,
    }
}

fn innermost(error: &(dyn std::error::Error + 'static)) -> String {
    let mut current = error;
    while let Some(next) = current.source() {
        current = next;
    }
    current.to_string()
}

fn is_tls(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(e) = current {
        if e.is::<rustls::Error>() {
            return true;
        }
        current = e.source();
    }
    false
}

pub type Locate = Arc<dyn Fn(DirectPin) -> Pin<Box<dyn Future<Output = Option<(String, u16)>> + Send>> + Send + Sync>;

pub struct DirectOptions {
    /// The machine as saved now (the directory's copy).
    pub saved: Arc<dyn Fn() -> Option<SavedDirect> + Send + Sync>,
    pub save: Arc<dyn Fn(SavedDirect) + Send + Sync>,
    /// Where the account says the machine is now; none when signed out.
    pub locate: Option<Locate>,
    /// The release the install command installs; none in development.
    pub release: Option<String>,
    pub client_name: String,
    /// Nothing is connected or paired while this account is signed out. None: no account needed.
    pub account: Option<Arc<crate::cloud::Cloud>>,
}

struct Direct {
    options: DirectOptions,
    identity: Arc<ClientIdentity>,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    reconnect_attempt: Option<usize>,
    last_locate: Option<Instant>,
    /// The pinned client and the certificate it pins, kept while the pin holds.
    http: Option<(String, reqwest::Client)>,
}

pub fn spawn_direct(runtime: &tokio::runtime::Handle, identity: Arc<ClientIdentity>, options: DirectOptions) -> MachineHandle {
    let (state, receiver) = watch::channel(MachineState::Checking);
    let (actions_tx, actions) = mpsc::unbounded_channel();
    let direct = Direct {
        options,
        identity,
        state,
        actions,
        reconnect_attempt: None,
        last_locate: None,
        http: None,
    };
    runtime.spawn(direct.run());
    MachineHandle::new(receiver, actions_tx)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

enum Next {
    Advance,
    Wait,
    Stop,
}

impl Direct {
    fn set(&self, state: MachineState) {
        self.state.send_replace(state);
    }

    fn current(&self) -> MachineState {
        self.state.borrow().clone()
    }

    async fn run(mut self) {
        let mut next = Next::Advance;
        loop {
            match next {
                Next::Advance => self.advance().await,
                Next::Wait => {}
                Next::Stop => return,
            }
            let action = match self.current() {
                MachineState::Ready { client, .. } => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep(PROBE_INTERVAL) => {
                        let health = client.get::<serde_json::Value>("/api/v2/machine/health");
                        next = match tokio::time::timeout(PROBE_TIMEOUT, health).await {
                            Ok(Ok(_)) => Next::Wait,
                            Ok(Err(error)) if error.certificate_mismatch() => Next::Advance,
                            _ => self.lost(format!("{} stopped answering.", self.label())),
                        };
                        continue;
                    }
                },
                MachineState::Reconnecting { retry_at, .. } => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep_until(retry_at.into()) => { next = Next::Advance; continue; }
                },
                MachineState::AwaitingConnect { .. } => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep(PAIR_POLL) => { next = self.try_pair().await; continue; }
                },
                _ => self.actions.recv().await,
            };
            next = match action {
                None | Some(MachineAction::Close) => Next::Stop,
                Some(MachineAction::Retry) => Next::Advance,
                Some(MachineAction::NewCode) => {
                    if let Some(saved) = (self.options.saved)()
                        && saved.pin.is_none()
                    {
                        self.show_command(saved, true);
                    }
                    Next::Wait
                }
                Some(MachineAction::Lost(message)) => match self.current() {
                    MachineState::Ready { .. } | MachineState::Reconnecting { .. } => self.lost(message),
                    _ => Next::Wait,
                },
                Some(_) => Next::Wait,
            };
        }
    }

    fn label(&self) -> String {
        (self.options.saved)().map(|s| s.label()).unwrap_or_default()
    }

    fn lost(&mut self, message: String) -> Next {
        self.reconnect_attempt.get_or_insert(0);
        self.schedule_reconnect(message);
        Next::Wait
    }

    fn schedule_reconnect(&mut self, message: String) {
        let attempt = self.reconnect_attempt.unwrap_or(0);
        let delay = RECONNECT_DELAYS[attempt.min(RECONNECT_DELAYS.len() - 1)];
        self.reconnect_attempt = Some(attempt + 1);
        self.set(MachineState::Reconnecting {
            message,
            retry_at: Instant::now() + Duration::from_secs(delay),
        });
    }

    /// Before pairing: the command with a live code, kept across restarts until it is close to expiring.
    fn show_command(&mut self, mut saved: SavedDirect, fresh: bool) {
        let pending = match saved.pending.clone() {
            Some(p) if !fresh && now_ms() - p.created_at_ms <= CODE_SHOWN_MS => p,
            _ => {
                let p = PendingCode {
                    code: new_code(),
                    created_at_ms: now_ms(),
                };
                saved.pending = Some(p.clone());
                (self.options.save)(saved.clone());
                p
            }
        };
        let (install_command, connect_command) = commands(self.options.release.as_deref(), &saved.host, saved.port, &pending.code);
        self.set(MachineState::AwaitingConnect {
            address: saved.address(),
            install_command,
            connect_command,
            code_expires_at_ms: pending.created_at_ms + CODE_SHOWN_MS,
        });
    }

    async fn try_pair(&mut self) -> Next {
        let Some(saved) = (self.options.saved)() else { return Next::Stop };
        let Some(pending) = saved.pending.clone().filter(|_| saved.pin.is_none()) else {
            return Next::Advance;
        };
        if now_ms() - pending.created_at_ms > CODE_SHOWN_MS {
            self.show_command(saved, true);
            return Next::Wait;
        }
        match pair(&saved.host, saved.port, &pending.code, &self.identity, &self.options.client_name).await {
            Paired::NotYet => Next::Wait,
            Paired::Refused(message) => {
                self.set(MachineState::Error { message, details: None });
                Next::Wait
            }
            Paired::Yes { pin, name } => {
                let mut saved = (self.options.saved)().unwrap_or(saved);
                saved.pending = None;
                saved.pin = Some(pin);
                if name.is_some() && saved.name.is_none() {
                    saved.name = name;
                }
                (self.options.save)(saved);
                self.set(MachineState::Pairing);
                Next::Advance
            }
        }
    }

    async fn advance(&mut self) {
        if self.options.account.as_ref().is_some_and(|a| !a.signed_in()) {
            return self.set(MachineState::SignedOut);
        }
        let Some(saved) = (self.options.saved)() else { return };
        let Some(pin) = saved.pin.clone() else {
            self.show_command(saved, false);
            return;
        };
        let label = saved.label();
        let origin = origin(&saved.host, saved.port);
        let http = match &self.http {
            Some((fingerprint, http)) if *fingerprint == pin.certificate_fingerprint => http.clone(),
            _ => {
                let http = crate::pin::pinned(&pin.certificate_fingerprint);
                self.http = Some((pin.certificate_fingerprint.clone(), http.clone()));
                http
            }
        };
        let machine = KnownMachine {
            fingerprint: pin.machine_fingerprint.clone(),
            public_key: pin.machine_public_key.clone(),
        };
        let client = Arc::new(MachineClient::new(origin, http, self.identity.clone(), machine));
        let error = match client.sign_in().await {
            Ok(()) => {
                // Every machine is on the account; one that isn't is registered there first (not known while the
                // account can't be reached: then it's used as before).
                if let Some(account) = &self.options.account
                    && account.owns_key(&pin.machine_fingerprint).await == Some(false)
                {
                    return self.set(MachineState::Error {
                        message: format!(
                            "{label} isn't on your Cotta account. On it, run `cotta register` and approve it in your browser, then Retry. If it says it's already registered (to an account that no longer has it), first run:\n{}",
                            crate::machine::RESET_RECORD
                        ),
                        details: None,
                    });
                }
                self.reconnect_attempt = None;
                self.set(MachineState::Ready {
                    client,
                    fingerprint: pin.machine_fingerprint,
                    machine_id: pin.machine_id,
                });
                return;
            }
            Err(error) => error,
        };
        let message = match error {
            ClientError::NotTrusted => {
                return self.set(MachineState::Error {
                    message: format!("{label} no longer trusts this app (it was revoked there). Remove the machine and add it again."),
                    details: None,
                });
            }
            ClientError::WrongMachine => {
                return self.set(MachineState::Error {
                    message: format!(
                        "The Cotta daemon at {label} has another identity than when it was paired. Remove the machine and add it again."
                    ),
                    details: None,
                });
            }
            other => other,
        };
        // Not there any more, or something else is: the machine may have moved; tried where it says it is now.
        if self.relocate(&saved, &pin).await {
            return Box::pin(self.advance()).await;
        }
        if message.certificate_mismatch() {
            return self.set(MachineState::Error {
                message: format!(
                    "{label} presented another certificate than when it was paired. If Cotta was reinstalled there, remove this machine and add it again."
                ),
                details: None,
            });
        }
        self.reconnect_attempt.get_or_insert(0);
        self.schedule_reconnect(format!("{label} could not be reached: {message}"));
    }

    /// Moves to the address the account last heard from the machine, when it differs; true when it moved.
    async fn relocate(&mut self, saved: &SavedDirect, pin: &DirectPin) -> bool {
        let Some(locate) = self.options.locate.clone() else { return false };
        if self.last_locate.is_some_and(|at| at.elapsed() < LOCATE_INTERVAL) {
            return false;
        }
        self.last_locate = Some(Instant::now());
        let Some((host, port)) = locate(pin.clone()).await else {
            return false;
        };
        if host == saved.host && port == saved.port {
            return false;
        }
        let Some(mut now) = (self.options.saved)() else { return false };
        now.host = host;
        now.port = port;
        (self.options.save)(now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_addresses() {
        assert_eq!(parse_address("tw.local"), Some(("tw.local".into(), DEFAULT_PORT)));
        assert_eq!(parse_address(" 10.0.0.5:4443 "), Some(("10.0.0.5".into(), 4443)));
        assert_eq!(parse_address("[fe80::1]:3000"), Some(("fe80::1".into(), 3000)));
        assert_eq!(parse_address("[fe80::1]"), Some(("fe80::1".into(), DEFAULT_PORT)));
        assert_eq!(parse_address("-oops"), None);
        assert_eq!(parse_address("host:0"), None);
        assert_eq!(parse_address("host:99999"), None);
        assert_eq!(parse_address("a b"), None);
        assert_eq!(parse_address(""), None);
    }

    #[test]
    fn proves_like_the_daemon() {
        // From apps/daemon's directPairProofs with the same inputs.
        let text = proof_text("client", "sha256:00", "pk", "nonce", None);
        assert_eq!(text, "cotta-direct-pair:v1\nclient\nsha256:00\npk\nnonce");
        let daemon = proof_text("daemon", "sha256:00", "pk", "nonce", Some("mk"));
        assert_eq!(daemon, "cotta-direct-pair:v1\ndaemon\nsha256:00\npk\nnonce\nmk");
        assert_eq!(
            hmac("key", "The quick brown fox jumps over the lazy dog"),
            "97yD9DBThCSxMpjmqm-xQ-9NWaFJRhdZl0edvC0aPNg"
        );
    }

    #[test]
    fn makes_codes_the_daemon_takes() {
        for _ in 0..200 {
            let code = new_code();
            assert_eq!(code.len(), 22);
            assert!(!code.starts_with('-'));
            assert!(code.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)));
        }
    }
}
