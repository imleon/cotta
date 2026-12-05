//! The machine on this Mac: the daemon installed here (or a development checkout's), from installed to connected.
//! It runs as a task on the core's runtime; the app sends actions and watches its state.
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};

use crate::cli::{DaemonCli, DaemonStatus};
use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::identity::ClientIdentity;
use crate::state::{MachineAction, MachineState, compare_versions};

const START_TIMEOUT: Duration = Duration::from_secs(120);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];
const REPOSITORY: &str = "imleon/cotta";

pub struct LocalOptions {
    pub cli: DaemonCli,
    /// "This Mac", in messages.
    pub label: String,
    /// Where the machine's key, as first seen here, is kept.
    pub known_file: PathBuf,
    /// Starts the daemon: `service install` when installed, `start` for a development checkout.
    pub start_args: Vec<String>,
    /// The release this app installs, and that the daemon follows (the app's own); none in development.
    pub release: Option<String>,
    /// The name the machine registers with; none lets the daemon use its host name.
    pub register_name: Option<String>,
    /// How this app is named on the machine ("Cotta on <host>").
    pub client_name: String,
    pub open_url: Arc<dyn Fn(String) + Send + Sync>,
}

/// One machine's connection, as the app holds it.
#[derive(Clone)]
pub struct MachineHandle {
    pub state: watch::Receiver<MachineState>,
    actions: mpsc::UnboundedSender<MachineAction>,
}

impl MachineHandle {
    pub fn act(&self, action: MachineAction) {
        let _ = self.actions.send(action);
    }

    pub fn current(&self) -> MachineState {
        self.state.borrow().clone()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Known {
    public_key: String,
    fingerprint: String,
}

/// The script that installs `version` from its GitHub release (as `install.sh` does by hand); `service` also
/// (re)starts the login service, which restarts a running daemon on the new version.
pub fn install_script(version: &str, service: bool) -> Result<String, String> {
    if !version.chars().all(|c| c.is_ascii_alphanumeric() || ".+-".contains(c)) {
        return Err(format!("not a release version: {version}"));
    }
    let url = format!("https://raw.githubusercontent.com/{REPOSITORY}/v{version}/apps/daemon/install.sh");
    Ok([
        "set -e".to_owned(),
        r#"command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || { echo "Installing Cotta needs curl or wget on this machine." >&2; exit 1; }"#.to_owned(),
        format!(r#"script=$(curl -fsSL {url} 2>/dev/null || wget -qO- {url}) || {{ echo "Could not download {url} with curl or wget." >&2; exit 1; }}"#),
        format!(r#"printf '%s\n' "$script" | sh -s -- --version {version}{}"#, if service { "" } else { " --no-service" }),
    ]
    .join("\n"))
}

struct Local {
    options: LocalOptions,
    identity: Arc<ClientIdentity>,
    http: reqwest::Client,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    actions_tx: mpsc::UnboundedSender<MachineAction>,
    reconnect_attempt: Option<usize>,
    /// The release an update was tried for in this run, so a failed one isn't retried in a loop.
    update_tried: bool,
    registration: Option<tokio::task::JoinHandle<()>>,
}

pub fn spawn_local(runtime: &tokio::runtime::Handle, identity: Arc<ClientIdentity>, options: LocalOptions) -> MachineHandle {
    let (state, receiver) = watch::channel(MachineState::Checking);
    let (actions_tx, actions) = mpsc::unbounded_channel();
    let http = reqwest::Client::builder().no_proxy().build().expect("http client");
    let local = Local {
        options,
        identity,
        http,
        state,
        actions,
        actions_tx: actions_tx.clone(),
        reconnect_attempt: None,
        update_tried: false,
        registration: None,
    };
    runtime.spawn(local.run());
    MachineHandle {
        state: receiver,
        actions: actions_tx,
    }
}

enum Next {
    Advance,
    Wait,
}

impl Local {
    fn set(&self, state: MachineState) {
        self.state.send_replace(state);
    }

    fn current(&self) -> MachineState {
        self.state.borrow().clone()
    }

    async fn run(mut self) {
        let mut next = Next::Advance;
        loop {
            if let Next::Advance = next {
                self.advance().await;
            }
            next = match self.current() {
                MachineState::Ready { client, .. } => tokio::select! {
                    action = self.actions.recv() => match action { Some(action) => self.act(action).await, None => return },
                    _ = tokio::time::sleep(PROBE_INTERVAL) => {
                        let health = self.http.get(format!("{}/api/v2/machine/health", client.base())).timeout(PROBE_TIMEOUT).send().await;
                        match health {
                            Ok(response) if response.status().is_success() => Next::Wait,
                            Ok(response) => self.lost(format!("{} answered {}.", self.options.label, response.status())),
                            Err(_) => self.lost(format!("{} stopped answering.", self.options.label)),
                        }
                    }
                },
                MachineState::Reconnecting { retry_at, .. } => tokio::select! {
                    action = self.actions.recv() => match action { Some(action) => self.act(action).await, None => return },
                    _ = tokio::time::sleep_until(retry_at.into()) => Next::Advance,
                },
                _ => match self.actions.recv().await {
                    Some(action) => self.act(action).await,
                    None => return,
                },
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

    async fn act(&mut self, action: MachineAction) -> Next {
        match action {
            MachineAction::Retry | MachineAction::TrustHost => Next::Advance,
            MachineAction::Lost(message) => match self.current() {
                MachineState::Ready { .. } | MachineState::Reconnecting { .. } => self.lost(message),
                _ => Next::Wait,
            },
            MachineAction::Install => {
                let Some(release) = self.options.release.clone() else {
                    return Next::Wait;
                };
                self.set(MachineState::Installing);
                let output = match install_script(&release, false) {
                    Ok(script) => DaemonCli::local("/bin/sh".into()).run(&["-c", &script]).await,
                    Err(error) => {
                        self.set(MachineState::Error {
                            message: error,
                            details: None,
                        });
                        return Next::Wait;
                    }
                };
                if !output.ok() {
                    self.set(MachineState::Error {
                        message: format!("Installing the Cotta daemon failed: {}", output.last_line()),
                        details: output.tail(30),
                    });
                    return Next::Wait;
                }
                Next::Advance
            }
            MachineAction::Start => self.start().await,
            MachineAction::Register => {
                self.register();
                Next::Wait
            }
            MachineAction::CancelRegister => {
                if let Some(registration) = self.registration.take() {
                    registration.abort();
                }
                Next::Advance
            }
        }
    }

    async fn start(&mut self) -> Next {
        if matches!(self.current(), MachineState::Starting) {
            return Next::Wait;
        }
        self.set(MachineState::Starting);
        let args: Vec<&str> = self.options.start_args.iter().map(String::as_str).collect();
        let output = self.options.cli.run(&args).await;
        if !output.ok() {
            self.set(MachineState::Error {
                message: format!("Starting the Cotta daemon failed: {}", output.last_line()),
                details: output.tail(30),
            });
            return Next::Wait;
        }
        // The service returns at once; the daemon listens only after indexing transcripts, which can take a while.
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if let Ok(status) = self.options.cli.status().await
                && status.running
                && status.url.is_some()
            {
                return Next::Advance;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let details = DaemonCli::local("/bin/sh".into()).run(&["-c", DIAGNOSE]).await;
        self.set(MachineState::Error {
            message: format!(
                "The Cotta daemon on {} did not start within {} seconds.",
                self.options.label,
                START_TIMEOUT.as_secs()
            ),
            details: details.tail(40),
        });
        Next::Wait
    }

    /// Runs `cotta register` and opens its approval link in the browser; the step ends when the command does.
    fn register(&mut self) {
        let MachineState::Unregistered { fingerprint } = self.current() else {
            return;
        };
        if self.registration.is_some() {
            return;
        }
        self.set(MachineState::Registering {
            fingerprint: fingerprint.clone(),
            user_code: None,
            verification_url: None,
        });
        let (cli, name, state, open, actions, label) = (
            self.options.cli.clone(),
            self.options.register_name.clone(),
            self.state.clone(),
            self.options.open_url.clone(),
            self.actions_tx.clone(),
            self.options.label.clone(),
        );
        self.registration = Some(tokio::spawn(async move {
            let mut args = vec!["register"];
            if let Some(name) = &name {
                args.extend(["--name", name]);
            }
            let mut output: Vec<String> = Vec::new();
            let mut opened = false;
            let code = cli
                .stream(&args, |line| {
                    output.push(line.to_owned());
                    if !opened
                        && let Some(url) = line
                            .split_whitespace()
                            .find(|w| w.starts_with("http") && w.contains("/activate?code="))
                    {
                        opened = true;
                        let user_code = url.split("code=").nth(1).map(str::to_owned);
                        state.send_replace(MachineState::Registering {
                            fingerprint: fingerprint.clone(),
                            user_code,
                            verification_url: Some(url.to_owned()),
                        });
                        open(url.to_owned());
                    }
                })
                .await;
            if code != Some(0) {
                let message = if opened {
                    "Registration did not finish (the code expired or was not approved). Try again.".to_owned()
                } else {
                    format!("Registering {label} failed before it could reach your Cotta account.")
                };
                let tail = output[output.len().saturating_sub(60)..].join("\n");
                state.send_replace(MachineState::Error {
                    message,
                    details: (!tail.trim().is_empty()).then_some(tail),
                });
                return;
            }
            let _ = actions.send(MachineAction::Retry);
        }));
    }

    fn known(&self) -> Option<Known> {
        serde_json::from_slice(&std::fs::read(&self.options.known_file).ok()?).ok()
    }

    fn remember(&self, status: &DaemonStatus) {
        let known = Known {
            public_key: status.machine.public_key.clone(),
            fingerprint: status.machine.fingerprint.clone(),
        };
        if let Some(dir) = self.options.known_file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(&self.options.known_file, serde_json::to_vec_pretty(&known).unwrap_or_default());
    }

    async fn advance(&mut self) {
        if self.registration.as_ref().is_some_and(|r| !r.is_finished()) {
            return;
        }
        self.registration = None;
        match self.connect().await {
            Ok(state) => {
                if state.ready() {
                    self.reconnect_attempt = None;
                }
                self.set(state);
            }
            Err(message) if self.reconnect_attempt.is_some() => self.schedule_reconnect(message),
            Err(message) => self.set(MachineState::Error { message, details: None }),
        }
    }

    /// Works out the current step, taking the automatic ones (updating, pairing, signing in).
    async fn connect(&mut self) -> Result<MachineState, String> {
        let cli = &self.options.cli;
        if !cli.program.exists() {
            let release = self.options.release.as_deref();
            return Ok(MachineState::NotInstalled {
                can_install: release.is_some(),
                command: release.and_then(|r| install_script(r, true).ok()),
            });
        }
        let mut status = cli.status().await?;
        if !status.running || status.url.is_none() {
            return Ok(MachineState::NotRunning);
        }
        if let Some(release) = self.options.release.clone()
            && compare_versions(&status.version, &release).is_lt()
            && !self.update_tried
        {
            self.update_tried = true;
            status = self.update(status, &release).await?;
        }
        if status.machine.machine_id.is_none() {
            return Ok(MachineState::Unregistered {
                fingerprint: status.machine.fingerprint,
            });
        }
        // `cotta status` ran on this Mac: the trusted source of the machine's key.
        match self.known() {
            Some(known) if known.public_key != status.machine.public_key => {
                return Err(format!(
                    "{}: the Cotta identity changed (now {}, was {}). If it was reset on purpose, remove {} and retry.",
                    self.options.label,
                    status.machine.fingerprint,
                    known.fingerprint,
                    self.options.known_file.display()
                ));
            }
            Some(_) => {}
            None => self.remember(&status),
        }
        let url = status.url.clone().unwrap_or_default();
        let machine = KnownMachine {
            fingerprint: status.machine.fingerprint.clone(),
            public_key: status.machine.public_key.clone(),
        };
        let client = Arc::new(MachineClient::new(url, self.http.clone(), self.identity.clone(), machine));
        match client.sign_in().await {
            Ok(()) => {}
            Err(ClientError::NotTrusted) => {
                self.set(MachineState::Pairing);
                self.pair(&client).await?;
                client
                    .sign_in()
                    .await
                    .map_err(|e| format!("Signing in to the daemon failed: {e}"))?;
            }
            Err(ClientError::Api { status: 404, .. }) => {
                return Err(format!(
                    "The Cotta daemon on {} ({}) is too old for this app. Update it to {} or later.",
                    self.options.label, status.version, MIN_DAEMON
                ));
            }
            Err(error) => return Err(format!("Signing in to the daemon failed: {error}")),
        }
        Ok(MachineState::Ready {
            client,
            fingerprint: status.machine.fingerprint,
            machine_id: status.machine.machine_id,
        })
    }

    /// Pairs this app's key, approved on the machine itself (`cotta clients approve`, the trusted path).
    async fn pair(&self, client: &MachineClient) -> Result<(), String> {
        let request = client
            .request_pairing(&self.options.client_name)
            .await
            .map_err(|e| format!("The daemon did not accept pairing: {e}"))?;
        let approved = self.options.cli.run(&["clients", "approve", &request.code, "--yes"]).await;
        if !approved.ok() {
            return Err(format!("Approving this app on the daemon failed: {}", approved.last_line()));
        }
        Ok(())
    }

    /// Installs `release` and restarts the daemon on it, then waits for the new one to answer. A failure leaves the
    /// old daemon to connect to.
    async fn update(&self, status: DaemonStatus, release: &str) -> Result<DaemonStatus, String> {
        self.set(MachineState::Updating {
            from: status.version.clone(),
            to: release.to_owned(),
        });
        let script = install_script(release, true)?;
        let output = DaemonCli::local("/bin/sh".into()).run(&["-c", &script]).await;
        if !output.ok() {
            eprintln!(
                "[{}] updating the daemon to {release} failed: {}",
                self.options.label,
                output.last_line()
            );
            return Ok(status);
        }
        let deadline = Instant::now() + UPDATE_TIMEOUT;
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_secs(1)).await;
            // `cotta status` reports the new version once the files are switched; it runs only once another process
            // answers.
            if let Ok(now) = self.options.cli.status().await
                && now.running
                && now.url.is_some()
                && compare_versions(&now.version, release).is_ge()
                && now.pid != status.pid
            {
                return Ok(now);
            }
        }
        self.options.cli.status().await
    }
}

/// The oldest daemon this app talks to (the first with Machine API v2).
pub const MIN_DAEMON: &str = "0.2.0-alpha.22";

/// Prints the daemon's service status and last log lines, for one that did not start.
const DIAGNOSE: &str = r#""$HOME/.cotta/current/bin/cotta" service status 2>&1; echo; echo "--- ~/.cotta/cotta.log (last 20 lines)"; tail -n 20 "$HOME/.cotta/cotta.log" 2>&1"#;
