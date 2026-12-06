//! A machine of the account this app reaches directly: its daemon listens with TLS on the addresses the account lists
//! for it (from its heartbeats), each showing the certificate the machine reported. Every address is tried at once and
//! the first that shows that certificate is used (the last one used first, when it still answers); the account's grant
//! for this app's key opens the session. Nothing is paired: the account is what both sides trust. A daemon older than
//! this app's release is asked to update to it, once connected.
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::select_ok;
use tokio::sync::{mpsc, watch};

use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::cloud::{Cloud, CloudMachine, host_port};
use crate::compat::{Fit, Reached, fit, probe};
use crate::identity::ClientIdentity;
use crate::machine::{MachineHandle, manual_install_command};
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
        self.retry_later(message);
        Next::Wait
    }

    /// The machine as unreachable, for `message`.
    fn unreachable(&self, message: String) -> Unreachable {
        Unreachable {
            last_seen_ms: (self.options.record)().and_then(|r| r.last_seen_at_ms),
            ..Unreachable::new(message)
        }
    }

    /// Unreachable: tried again by itself, backing off.
    fn retry_later(&mut self, message: String) {
        let attempt = self.reconnect_attempt.unwrap_or(0);
        let delay = RECONNECT_DELAYS[attempt.min(RECONNECT_DELAYS.len() - 1)];
        self.reconnect_attempt = Some(attempt + 1);
        let unreachable = Unreachable {
            retry_at: Some(Instant::now() + Duration::from_secs(delay)),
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
    async fn reach(&mut self, record: &CloudMachine) -> Result<Reached, ClientError> {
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
        let probes: Vec<_> = addresses
            .iter()
            .map(|(url, certificate)| probe(url.clone(), self.pinned(certificate)))
            .collect();
        select_ok(probes).await.map(|(reached, _)| reached)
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
            let message = if record.online {
                format!(
                    "{label} doesn't accept direct connections. On it, run `cotta connect --listen <the address this Mac reaches it at>`; Cotta connects once your account hears of it."
                )
            } else {
                format!("{label} is offline, and listed no address Cotta can reach it at.")
            };
            self.set(MachineState::Unreachable(self.unreachable(message)));
            return Next::Wait;
        }
        let reached = match self.reach(&record).await {
            Ok(reached) => reached,
            Err(error) => {
                let message = if error.certificate_mismatch() {
                    format!("{label} answered with another certificate than it reported to your account.")
                } else {
                    format!("{label} could not be reached at {}: {error}", addresses_text(&record))
                };
                self.retry_later(message);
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
                self.retry_later(format!("Signing in to {label} failed: {error}"));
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

/// The machine's addresses, for a message.
fn addresses_text(record: &CloudMachine) -> String {
    record.usable_addresses().map(|a| host_port(&a.url)).collect::<Vec<_>>().join(", ")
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
