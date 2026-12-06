//! A machine of the account this app reaches directly: its daemon listens with TLS on the addresses the account lists
//! for it (from its heartbeats), each showing the certificate the machine reported. Every address is tried at once and
//! the first that shows that certificate is used (the last one used first, when it still answers); the account's grant
//! for this app's key opens the session. Nothing is paired: the account is what both sides trust.
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::{BoxFuture, FutureExt, select_ok};
use serde::Deserialize;
use tokio::sync::{mpsc, watch};

use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::cloud::{Cloud, CloudMachine, host_port};
use crate::identity::ClientIdentity;
use crate::machine::MachineHandle;
use crate::state::{MachineAction, MachineState, compare_versions};

const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];

pub struct DirectOptions {
    /// The machine as the account last listed it; None once it is gone from there.
    pub record: Arc<dyn Fn() -> Option<CloudMachine> + Send + Sync>,
    /// The address last connected at, tried first.
    pub last_address: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    /// Keeps the address a connection was made at.
    pub connected_at: Arc<dyn Fn(String) + Send + Sync>,
    pub account: Arc<Cloud>,
}

struct Direct {
    options: DirectOptions,
    identity: Arc<ClientIdentity>,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    reconnect_attempt: Option<usize>,
    /// A client pinned to each certificate seen.
    pinned: HashMap<String, reqwest::Client>,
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
    };
    runtime.spawn(direct.run());
    MachineHandle::new(receiver, actions_tx)
}

enum Next {
    Advance,
    Wait,
    Stop,
}

/// `GET /api/v2/machine/health`, public: what the daemon is.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    api_versions: Vec<u32>,
}

/// An address that answered with the machine's certificate.
struct Reached {
    url: String,
    http: reqwest::Client,
    health: Health,
}

/// Reaches `url`'s health with `http` (pinned to the address's certificate, so an answer is from the machine).
fn probe(url: String, http: reqwest::Client) -> BoxFuture<'static, Result<Reached, ClientError>> {
    async move {
        let response = http
            .get(format!("{url}/api/v2/machine/health"))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(ClientError::Transport(format!("answered {}", response.status())));
        }
        let health: Health = response.json().await?;
        Ok(Reached { url, http, health })
    }
    .boxed()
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
                Next::Advance => self.advance().await,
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
                MachineState::Reconnecting { retry_at, .. } => tokio::select! {
                    action = self.actions.recv() => action,
                    _ = tokio::time::sleep_until(retry_at.into()) => { next = Next::Advance; continue; }
                },
                _ => self.actions.recv().await,
            };
            next = match action {
                None | Some(MachineAction::Close) => Next::Stop,
                Some(MachineAction::Retry) => Next::Advance,
                Some(MachineAction::Lost(message)) => match self.current() {
                    MachineState::Ready { .. } | MachineState::Reconnecting { .. } => self.lost(message),
                    _ => Next::Wait,
                },
                Some(_) => Next::Wait,
            };
        }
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

    async fn advance(&mut self) {
        if !self.options.account.signed_in() {
            return self.set(MachineState::SignedOut);
        }
        let Some(record) = (self.options.record)() else { return };
        let label = record.name.clone();
        if record.usable_addresses().next().is_none() {
            return self.set(MachineState::Error {
                message: if record.online {
                    format!(
                        "{label} doesn't accept direct connections. On it, run `cotta connect --listen <the address this Mac reaches it at>`; Cotta connects once your account hears of it."
                    )
                } else {
                    format!("{label} is offline, and listed no address Cotta can reach it at.")
                },
                details: None,
            });
        }
        let reached = match self.reach(&record).await {
            Ok(reached) => reached,
            Err(error) => {
                let message = if error.certificate_mismatch() {
                    format!("{label} answered with another certificate than it reported to your account.")
                } else {
                    format!("{label} could not be reached at {}: {error}", addresses_text(&record))
                };
                self.reconnect_attempt.get_or_insert(0);
                return self.schedule_reconnect(message);
            }
        };
        if !reached.health.api_versions.contains(&2)
            || reached
                .health
                .version
                .as_deref()
                .is_some_and(|v| compare_versions(v, crate::machine::MIN_DAEMON).is_lt())
        {
            return self.set(MachineState::Error {
                message: format!(
                    "The Cotta daemon on {label} ({}) is too old for this app. Update it to this app's release.",
                    reached.health.version.as_deref().unwrap_or("unknown version")
                ),
                details: None,
            });
        }
        let machine = KnownMachine {
            fingerprint: record.fingerprint.clone(),
        };
        let client = Arc::new(MachineClient::new(
            reached.url.clone(),
            reached.http,
            self.identity.clone(),
            machine,
            self.options.account.clone(),
        ));
        match client.sign_in().await {
            Ok(()) => {
                (self.options.connected_at)(reached.url);
                self.reconnect_attempt = None;
                self.set(MachineState::Ready {
                    client,
                    fingerprint: record.fingerprint,
                    machine_id: Some(record.machine_id),
                });
            }
            Err(error @ (ClientError::Refused(_) | ClientError::WrongMachine | ClientError::Grant(_))) => {
                self.set(MachineState::Error {
                    message: format!("Cotta could not sign in to {label}: {error}."),
                    details: None,
                });
            }
            // The daemon is too old for the account's grants (it answers them as invalid).
            Err(ClientError::Api { code, .. }) if code == "invalid_session_request" => self.set(MachineState::Error {
                message: format!("The Cotta daemon on {label} is too old for this app. Update it to this app's release."),
                details: None,
            }),
            Err(error) => {
                self.reconnect_attempt.get_or_insert(0);
                self.schedule_reconnect(format!("Signing in to {label} failed: {error}"));
            }
        }
    }
}

/// The machine's addresses, for a message.
fn addresses_text(record: &CloudMachine) -> String {
    record.usable_addresses().map(|a| host_port(&a.url)).collect::<Vec<_>>().join(", ")
}
