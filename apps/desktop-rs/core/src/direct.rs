//! A machine of the account this app reaches directly: its daemon listens with TLS on the addresses the account lists
//! for it (from its heartbeats), each showing the certificate the machine reported. Every address is tried at once and
//! the first that shows that certificate is used (the last one used first, when it still answers); the account's grant
//! for this app's key opens the session. Nothing is paired: the account is what both sides trust. A daemon older than
//! this app's release is asked to update to it, once connected.
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use tokio::sync::{mpsc, watch};

use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::cloud::{Cloud, CloudMachine, host_port};
use crate::compat::{Fit, Reached, fit, probe};
use crate::identity::ClientIdentity;
use crate::machine::{MachineHandle, manual_install_command};
use crate::route::{LocalNetwork, Route, local_networks, route_to};
use crate::state::{Incompatible, MachineAction, MachineState, Unreachable, compare_versions};

const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];
/// How long an update may take (downloading the release, then the restart) before the old daemon is used again.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
const UPDATE_POLL: Duration = Duration::from_secs(2);

pub struct DirectOptions {
    /// The machine as the account last listed it; None once it is gone from there.
    pub record: Arc<dyn Fn() -> Option<CloudMachine> + Send + Sync>,
    /// The address last connected at, tried first.
    pub last_address: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// Keeps the address a connection was made at.
    pub connected_at: Arc<dyn Fn(String) + Send + Sync>,
    pub account: Arc<Cloud>,
    /// The release the daemon is updated to when older (the app's own); none in development.
    pub release: Option<String>,
}

struct Direct {
    options: DirectOptions,
    identity: Arc<ClientIdentity>,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    reconnect_attempt: Option<usize>,
    /// A client pinned to each certificate seen.
    pinned: HashMap<String, reqwest::Client>,
    /// An update was asked for in this run, so a failed one isn't asked for in a loop.
    update_tried: bool,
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
        pinned: HashMap::new(),
        update_tried: false,
    };
    runtime.spawn(direct.run());
    MachineHandle::new(receiver, actions_tx)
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

    fn label(&self) -> String {
        (self.options.record)().map(|r| r.name).unwrap_or_default()
    }

    async fn run(mut self) {
        let mut next = Next::Advance;
        loop {
            match next {
                Next::Advance => loop {
                    match self.advance().await {
                        Next::Advance => continue,
                        Next::Stop => return,
                        Next::Wait => break,
                    }
                },
                Next::Wait => {}
                Next::Stop => return,
            }
            let action = match self.current() {
                MachineState::Ready { client, .. } => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep(PROBE_INTERVAL) => {
                        next = match probe(client.base().to_owned(), client.http().clone()).await {
                            Ok(_) => Next::Wait,
                            Err(error) if error.certificate_mismatch() => Next::Advance,
                            Err(_) => self.lost(format!("{} stopped answering.", self.label())),
                        };
                        continue;
                    }
                },
                MachineState::Unreachable(Unreachable {
                    retry_at: Some(retry_at), ..
                }) => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep_until(retry_at.into()) => { next = Next::Advance; continue; }
                },
                _ => self.actions.recv().await,
            };
            next = match action {
                None | Some(MachineAction::Close) => Next::Stop,
                Some(MachineAction::Retry) => Next::Advance,
                Some(MachineAction::Lost(message)) => {
                    let current = self.current();
                    if current.ready() || current.reconnecting() {
                        self.lost(message)
                    } else {
                        Next::Wait
                    }
                }
                Some(_) => Next::Wait,
            };
        }
    }

    fn lost(&mut self, message: String) -> Next {
        self.retry_later(message, None);
        Next::Wait
    }

    /// The machine as unreachable, for `message`.
    fn unreachable(&self, message: String) -> Unreachable {
        Unreachable {
            // Only while the account has it offline: an online machine's would be when this message was made.
            last_seen_ms: (self.options.record)().filter(|r| !r.online).and_then(|r| r.last_seen_at_ms),
            ..Unreachable::new(message)
        }
    }

    /// Unreachable: tried again by itself, backing off.
    fn retry_later(&mut self, message: String, details: Option<String>) {
        let attempt = self.reconnect_attempt.unwrap_or(0);
        let delay = RECONNECT_DELAYS[attempt.min(RECONNECT_DELAYS.len() - 1)];
        self.reconnect_attempt = Some(attempt + 1);
        let unreachable = Unreachable {
            retry_at: Some(Instant::now() + Duration::from_secs(delay)),
            details,
            ..self.unreachable(message)
        };
        self.set(MachineState::Unreachable(unreachable));
    }

    fn pinned(&mut self, certificate: &str) -> reqwest::Client {
        self.pinned
            .entry(certificate.to_owned())
            .or_insert_with(|| crate::pin::pinned(certificate))
            .clone()
    }

    /// The first of the machine's addresses to answer with its certificate: the last one used, if it does, else any.
    /// None answering: what went wrong at each.
    async fn reach(&mut self, record: &CloudMachine) -> Result<Reached, Vec<(String, ClientError)>> {
        let addresses: Vec<(String, String)> = record
            .usable_addresses()
            .map(|a| (a.url.trim_end_matches('/').to_owned(), a.certificate_fingerprint.clone()))
            .collect();
        if let Some(last) = (self.options.last_address)()
            && let Some((url, certificate)) = addresses.iter().find(|(url, _)| *url == last)
        {
            let http = self.pinned(certificate);
            if let Ok(reached) = probe(url.clone(), http).await {
                return Ok(reached);
            }
        }
        let mut probes: FuturesUnordered<_> = addresses
            .iter()
            .map(|(url, certificate)| {
                let (url, probe) = (url.clone(), probe(url.clone(), self.pinned(certificate)));
                async move { (url, probe.await) }
            })
            .collect();
        let mut failures = Vec::new();
        while let Some((url, result)) = probes.next().await {
            match result {
                Ok(reached) => return Ok(reached),
                Err(error) => failures.push((url, error)),
            }
        }
        Err(failures)
    }

    /// Takes the machine along the chain: reachable, compatible, accessible, usable (and updated, if older).
    async fn advance(&mut self) -> Next {
        if !self.options.account.signed_in() {
            self.set(MachineState::SignedOut);
            return Next::Wait;
        }
        let Some(record) = (self.options.record)() else { return Next::Wait };
        let label = record.name.clone();
        if record.usable_addresses().next().is_none() {
            // Tried again when its addresses on the account change.
            let unreachable = if record.online {
                Unreachable {
                    details: Some(no_address_details(&label, &local_networks())),
                    ..self.unreachable(format!("{label} accepts connections only from itself."))
                }
            } else {
                self.unreachable(format!("{label} is offline, and listed no address Cotta can reach it at."))
            };
            self.set(MachineState::Unreachable(unreachable));
            return Next::Wait;
        }
        let reached = match self.reach(&record).await {
            Ok(reached) => reached,
            Err(failures) => {
                if failures.iter().any(|(_, error)| error.certificate_mismatch()) {
                    self.retry_later(
                        format!("{label} answered with another certificate than it reported to your account."),
                        None,
                    );
                } else {
                    let (message, details) = unreached(&label, &record, &failures, &local_networks());
                    self.retry_later(message, Some(details));
                }
                return Next::Wait;
            }
        };
        let update_to = match fit(&reached.health, self.options.release.as_deref()) {
            Fit::Usable { update_to } => update_to,
            Fit::DaemonTooOld => {
                self.set(self.too_old(reached.health.version));
                return Next::Wait;
            }
            Fit::AppTooOld => {
                self.set(MachineState::Incompatible(Incompatible::AppTooOld {
                    version: reached.health.version,
                }));
                return Next::Wait;
            }
        };
        let machine = KnownMachine {
            fingerprint: record.fingerprint.clone(),
        };
        let client = Arc::new(MachineClient::new(
            reached.url.clone(),
            reached.http.clone(),
            self.identity.clone(),
            machine,
            self.options.account.clone(),
        ));
        match client.sign_in().await {
            Ok(()) => {}
            Err(error @ (ClientError::Refused(_) | ClientError::WrongMachine | ClientError::Grant(_))) => {
                self.set(MachineState::NoAccess {
                    message: format!("Cotta could not sign in to {label}: {error}."),
                });
                return Next::Wait;
            }
            // The daemon is too old for the account's grants (it answers them as invalid).
            Err(ClientError::Api { code, .. }) if code == "invalid_session_request" => {
                self.set(self.too_old(reached.health.version));
                return Next::Wait;
            }
            Err(error) => {
                self.retry_later(format!("Signing in to {label} failed: {error}"), None);
                return Next::Wait;
            }
        }
        (self.options.connected_at)(reached.url.clone());
        self.reconnect_attempt = None;
        if let Some(to) = update_to
            && !self.update_tried
        {
            self.update_tried = true;
            let from = reached.health.version.clone().unwrap_or_default();
            return self.update(&client, &reached, from, to).await;
        }
        self.set(MachineState::Ready {
            client,
            fingerprint: record.fingerprint,
            machine_id: Some(record.machine_id),
        });
        Next::Wait
    }

    fn too_old(&self, version: Option<String>) -> MachineState {
        MachineState::Incompatible(Incompatible::DaemonTooOld {
            version,
            command: self.options.release.as_deref().map(manual_install_command),
            details: None,
        })
    }

    /// Asks the daemon to update to `to`, then waits for it to answer on it; signed in again after (on the old one if
    /// the update didn't happen: it still works with this app).
    async fn update(&mut self, client: &MachineClient, reached: &Reached, from: String, to: String) -> Next {
        let label = self.label();
        self.set(MachineState::Incompatible(Incompatible::Updating { from, to: to.clone() }));
        match client.start_update(&to).await {
            Ok(()) => {}
            Err(ClientError::Api { code, .. }) if code == "update_in_progress" => {}
            Err(error) => {
                eprintln!("[{label}] updating the daemon to {to} failed: {error}");
                return Next::Advance;
            }
        }
        let deadline = Instant::now() + UPDATE_TIMEOUT;
        while Instant::now() < deadline {
            tokio::select! {
                action = self.actions.recv() => match action {
                    None | Some(MachineAction::Close) => return Next::Stop,
                    _ => {}
                },
                _ = tokio::time::sleep(UPDATE_POLL) => {}
            }
            // The certificate is the machine's, and stays: the same client reaches the new daemon.
            if let Ok(now) = probe(reached.url.clone(), reached.http.clone()).await
                && now.health.version.as_deref().is_some_and(|v| compare_versions(v, &to).is_ge())
            {
                return Next::Advance;
            }
        }
        eprintln!(
            "[{label}] the daemon did not come back on {to} within {} seconds",
            UPDATE_TIMEOUT.as_secs()
        );
        Next::Advance
    }
}

/// This Mac's networks, for a message: `This Mac's networks: en0 192.168.1.23/24, utun4 100.70.0.1 (Tailscale).`
fn networks_text(networks: &[LocalNetwork]) -> Option<String> {
    (!networks.is_empty()).then(|| {
        let list: Vec<String> = networks.iter().map(LocalNetwork::describe).collect();
        format!("This Mac's networks: {}.", list.join(", "))
    })
}

/// Why an online machine with no address can't be reached, and what to run on it.
fn no_address_details(label: &str, networks: &[LocalNetwork]) -> String {
    let mut lines = vec![
        format!("Cotta on {label} listens only on 127.0.0.1, for apps on {label} itself, so other machines can't connect."),
        format!(
            "To let this Mac connect, run on {label}: `cotta connect --listen <its IP on a network this Mac is on>` (its LAN or Tailscale IP). This Mac connects within a minute after."
        ),
    ];
    lines.extend(networks_text(networks));
    lines.join("\n")
}

/// The message and details when none of a machine's addresses answered: what went wrong at each, and whether this Mac
/// can route there at all.
fn unreached(label: &str, record: &CloudMachine, failures: &[(String, ClientError)], networks: &[LocalNetwork]) -> (String, String) {
    let mut lines = Vec::new();
    let mut off_network = false;
    for address in record.usable_addresses() {
        let url = address.url.trim_end_matches('/');
        let Some((_, error)) = failures.iter().find(|(failed, _)| failed == url) else {
            continue;
        };
        let parsed = url::Url::parse(url).ok();
        let host = parsed.as_ref().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
        let port = parsed.as_ref().and_then(url::Url::port_or_known_default).unwrap_or_default();
        let error_text = error.to_string();
        let hint = match route_to(&host, networks) {
            Route::NotOnNetwork => {
                off_network = true;
                Some("This Mac isn't on that network (another LAN, or the inside of a jump host or NAT).".to_owned())
            }
            Route::NoTailscale => {
                off_network = true;
                Some("That is a Tailscale address, and this Mac isn't on Tailscale.".to_owned())
            }
            _ if error_text.contains("refused") => Some(format!("Nothing listens on port {port} there: is Cotta running on {label}?")),
            Route::OnNetwork(interface) if error_text.contains("timed out") => Some(format!(
                "This Mac is on that network ({interface}): a firewall on {label} may be blocking port {port}."
            )),
            _ => None,
        };
        let on = address.interface.as_deref().map(|i| format!(" ({i})")).unwrap_or_default();
        lines.push(format!(
            "{}{on}: {error_text}.{}",
            host_port(url),
            hint.map(|h| format!(" {h}")).unwrap_or_default()
        ));
    }
    if off_network {
        lines.push(format!(
            "To connect from here, run on {label}: `cotta connect --listen <its IP on a network this Mac is on>`."
        ));
        lines.extend(networks_text(networks));
    }
    let message = match record.usable_addresses().count() {
        1 => format!(
            "{label} could not be reached at {}.",
            host_port(&record.usable_addresses().next().map(|a| a.url.clone()).unwrap_or_default())
        ),
        _ => format!("{label} could not be reached at any of its addresses."),
    };
    (message, lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;
    use crate::client::tests::serve;
    use crate::cloud::tests::Memory;

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64)
    }

    fn lan() -> Vec<LocalNetwork> {
        vec![LocalNetwork {
            interface: "en0".into(),
            address: "192.168.1.23".parse().unwrap(),
            mask: "255.255.255.0".parse().unwrap(),
        }]
    }

    /// Each address says what went wrong there, and whether this Mac is on its network at all.
    #[test]
    fn says_why_each_address_failed() {
        let record: CloudMachine = serde_json::from_value(json!({
            "machineId": "m1",
            "name": "Mac.lan",
            "fingerprint": "SHA256:m",
            "online": true,
            "addresses": [
                { "url": "https://10.0.3.7:7443", "certificateFingerprint": "sha256:ab", "interface": "en0" },
                { "url": "https://192.168.1.40:7443", "certificateFingerprint": "sha256:ab", "interface": "en1" },
                { "url": "https://100.101.1.2:7443", "certificateFingerprint": "sha256:ab", "interface": "utun3" },
            ],
        }))
        .unwrap();
        let failures = vec![
            ("https://10.0.3.7:7443".to_owned(), ClientError::Transport("timed out".into())),
            ("https://192.168.1.40:7443".to_owned(), ClientError::Transport("timed out".into())),
            ("https://100.101.1.2:7443".to_owned(), ClientError::Transport("timed out".into())),
        ];
        let (message, details) = unreached("Mac.lan", &record, &failures, &lan());
        assert_eq!(message, "Mac.lan could not be reached at any of its addresses.");
        let lines: Vec<&str> = details.lines().collect();
        assert_eq!(
            lines[0],
            "10.0.3.7:7443 (en0): timed out. This Mac isn't on that network (another LAN, or the inside of a jump host or NAT)."
        );
        assert_eq!(
            lines[1],
            "192.168.1.40:7443 (en1): timed out. This Mac is on that network (en0): a firewall on Mac.lan may be blocking port 7443."
        );
        assert_eq!(
            lines[2],
            "100.101.1.2:7443 (utun3): timed out. That is a Tailscale address, and this Mac isn't on Tailscale."
        );
        assert!(lines[3].starts_with("To connect from here, run on Mac.lan: `cotta connect --listen"));
        assert_eq!(lines[4], "This Mac's networks: en0 192.168.1.23/24.");

        let refused = vec![(
            "https://192.168.1.40:7443".to_owned(),
            ClientError::Transport("Connection refused (os error 61)".into()),
        )];
        let (_, details) = unreached("Mac.lan", &record, &refused, &lan());
        assert_eq!(
            details,
            "192.168.1.40:7443 (en1): Connection refused (os error 61). Nothing listens on port 7443 there: is Cotta running on Mac.lan?"
        );
    }

    /// An online machine with no address listens only on loopback: say so, with the command and this Mac's networks.
    #[test]
    fn says_what_to_run_when_a_machine_has_no_address() {
        let details = no_address_details("Mac.lan", &lan());
        assert!(details.contains("listens only on 127.0.0.1"));
        assert!(details.contains("`cotta connect --listen <its IP on a network this Mac is on>`"));
        assert!(details.ends_with("This Mac's networks: en0 192.168.1.23/24."));
    }

    /// A daemon older than the app's release is asked to update, then used on the new version.
    #[tokio::test]
    async fn updates_an_older_daemon() {
        let identity = Arc::new(ClientIdentity::generate());
        let cloud_url = serve(Arc::new(|_, _, _| {
            (200, json!({ "grant": "g", "expiresAtMs": now_ms() + 12 * 3600 * 1000 }))
        }))
        .await;
        let stored = json!({ "token": "tok", "githubLogin": "octo" }).to_string().into_bytes();
        let cloud = Cloud::new(
            cloud_url,
            Box::new(Memory(Mutex::new(Some(stored)))),
            "test".into(),
            identity.client_id.clone(),
            identity.public_key.clone(),
            Arc::new(|_| {}),
        );
        let updates = Arc::new(Mutex::new(Vec::<String>::new()));
        let daemon_url = {
            let updates = updates.clone();
            serve(Arc::new(move |line, _, body| match line {
                "GET /api/v2/machine/health" => {
                    let version = if updates.lock().unwrap().is_empty() {
                        "0.2.0-alpha.22"
                    } else {
                        "0.2.0-alpha.24"
                    };
                    (200, json!({ "ok": true, "version": version, "apiVersions": [2] }))
                }
                "POST /api/v2/auth/challenge" => (
                    200,
                    json!({ "nonce": "n1", "expiresAtMs": 0, "machine": { "publicKey": "mk", "fingerprint": "SHA256:m" } }),
                ),
                "POST /api/v2/auth/session" => (200, json!({ "token": "t", "expiresAtMs": now_ms() + 3600 * 1000 })),
                "POST /api/v2/machine/update" => {
                    updates
                        .lock()
                        .unwrap()
                        .push(body["version"].as_str().unwrap_or_default().to_owned());
                    (202, json!({ "status": "started", "version": body["version"] }))
                }
                other => panic!("unexpected {other}"),
            }))
            .await
        };
        let record: CloudMachine = serde_json::from_value::<CloudMachine>(json!({
            "machineId": "m1",
            "name": "tw",
            "fingerprint": "SHA256:m",
            "online": true,
            "addresses": [{ "url": daemon_url, "certificateFingerprint": "sha256:ab" }],
        }))
        .unwrap();
        let handle = spawn_direct(
            &tokio::runtime::Handle::current(),
            identity,
            DirectOptions {
                record: Arc::new(move || Some(record.clone())),
                last_address: Arc::new(|| None),
                connected_at: Arc::new(|_| {}),
                account: cloud,
                release: Some("0.2.0-alpha.24".to_owned()),
            },
        );
        let mut state = handle.state.clone();
        let mut updating = false;
        let ready = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                match state.borrow_and_update().clone() {
                    MachineState::Ready { .. } => return,
                    MachineState::Incompatible(Incompatible::Updating { from, to }) => {
                        assert_eq!((from.as_str(), to.as_str()), ("0.2.0-alpha.22", "0.2.0-alpha.24"));
                        updating = true;
                    }
                    MachineState::Checking | MachineState::Unreachable(_) => {}
                    other => panic!("unexpected {other:?}"),
                }
                state.changed().await.unwrap();
            }
        })
        .await;
        assert!(ready.is_ok(), "not ready: {:?}", handle.current());
        assert!(updating);
        assert_eq!(*updates.lock().unwrap(), vec!["0.2.0-alpha.24".to_owned()]);
    }
}
