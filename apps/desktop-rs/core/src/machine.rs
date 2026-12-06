//! This Mac's connection, from installed to connected: its daemon (or a development checkout's), over its loopback
//! TLS listener. It runs as a task on the core's runtime; the app sends actions and watches its state. Other machines
//! are reached directly (`direct`); SSH only installs Cotta on them (`install`).
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};

use crate::cli::{DaemonCli, DaemonStatus};
use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::cloud::Cloud;
use crate::compat::{Fit, MIN_DAEMON, fit, probe};
use crate::identity::ClientIdentity;
use crate::ssh::DIAGNOSE;
use crate::state::{Incompatible, MachineAction, MachineState, Setup, Unreachable, compare_versions};

const START_TIMEOUT: Duration = Duration::from_secs(120);
/// How long an install may take (downloading the daemon) before it is given up.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];
const REPOSITORY: &str = "imleon/cotta";
/// The first daemon with `cotta register --replace`.
const REPLACE_SINCE: &str = "0.2.0-alpha.23";
/// Sets a machine's registration aside, for daemons before `--replace`.
pub(crate) const RESET_RECORD: &str = "mv ~/.cotta/identity/machine.json ~/.cotta/identity/machine.json.old";

pub struct MachineOptions {
    pub cli: DaemonCli,
    /// "This Mac", in messages.
    pub label: String,
    /// Where the machine's key, as first seen here, is kept.
    pub known_file: PathBuf,
    /// Starts the daemon: `service install` when installed, `start` for a development checkout.
    pub start_args: Vec<String>,
    /// The release this app installs (the app's own; none in development). This Mac's daemon also follows it.
    pub release: Option<String>,
    /// The name the machine registers with; none lets the daemon use its host name.
    pub register_name: Option<String>,
    pub open_url: Arc<dyn Fn(String) + Send + Sync>,
    /// The Cotta account the app signs in to: nothing is connected while signed out, the machine is registered to it
    /// (approved by the app, without the browser), its grant opens the machine's sessions, and one on another account
    /// isn't used.
    pub account: Arc<Cloud>,
}

/// One machine's connection, as the app holds it.
#[derive(Clone)]
pub struct MachineHandle {
    pub state: watch::Receiver<MachineState>,
    actions: mpsc::UnboundedSender<MachineAction>,
}

impl MachineHandle {
    pub(crate) fn new(state: watch::Receiver<MachineState>, actions: mpsc::UnboundedSender<MachineAction>) -> MachineHandle {
        MachineHandle { state, actions }
    }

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

/// Runs `cotta register` on a machine (`--replace` for one its account lost) and approves its code for the app's
/// account; `on_code` hears the code and its approval link as the command prints them (no code: open the link). Done
/// when the command is; what went wrong, and what it printed.
pub(crate) async fn register(
    cli: &DaemonCli,
    account: &Cloud,
    name: Option<&str>,
    replace: bool,
    label: &str,
    mut on_code: impl FnMut(Option<String>, &str),
) -> Result<(), (String, Option<String>)> {
    let cloud_url = account.url().to_owned();
    let mut args = vec!["register", "--cloud", &cloud_url];
    if let Some(name) = name {
        args.extend(["--name", name]);
    }
    if replace {
        args.push("--replace");
    }
    let mut output: Vec<String> = Vec::new();
    let mut opened = false;
    let (code_tx, mut code_rx) = mpsc::unbounded_channel::<String>();
    let command = cli.stream(&args, |line| {
        output.push(line.to_owned());
        if !opened
            && let Some(url) = line
                .split_whitespace()
                .find(|w| w.starts_with("http") && w.contains("/activate?code="))
        {
            opened = true;
            let user_code = url.split("code=").nth(1).map(str::to_owned);
            on_code(user_code.clone(), url);
            if let Some(user_code) = user_code {
                let _ = code_tx.send(user_code);
            }
        }
    });
    // The app approves the code itself; a refusal ends the command (it would wait for nothing).
    let approve = async {
        let Some(user_code) = code_rx.recv().await else {
            return std::future::pending().await;
        };
        match account.approve_registration(&user_code).await {
            Ok(_) => std::future::pending().await,
            Err(error) => error,
        }
    };
    let code = tokio::select! {
        code = command => code,
        refused = approve => return Err((refused, None)),
    };
    if code == Some(0) {
        return Ok(());
    }
    let message = if opened {
        "Registration did not finish (the code expired or was not approved). Try again.".to_owned()
    } else {
        format!("Registering {label} failed before it could reach your Cotta account.")
    };
    let tail = output[output.len().saturating_sub(60)..].join("\n");
    Err((message, (!tail.trim().is_empty()).then_some(tail)))
}

/// The line a user runs on a machine to install `version` by hand.
pub fn manual_install_command(version: &str) -> String {
    format!("curl -fsSL https://raw.githubusercontent.com/{REPOSITORY}/v{version}/apps/daemon/install.sh | sh -s -- --version {version}")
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

struct Machine {
    options: MachineOptions,
    identity: Arc<ClientIdentity>,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    actions_tx: mpsc::UnboundedSender<MachineAction>,
    reconnect_attempt: Option<usize>,
    /// The release an update was tried for in this run, so a failed one isn't retried in a loop.
    update_tried: bool,
    registration: Option<tokio::task::JoinHandle<()>>,
    /// The daemon's version, as `cotta status` last reported it.
    daemon_version: Option<String>,
    /// The client pinned to the daemon's certificate, and that certificate.
    pinned: Option<(String, reqwest::Client)>,
}

pub fn spawn_machine(runtime: &tokio::runtime::Handle, identity: Arc<ClientIdentity>, options: MachineOptions) -> MachineHandle {
    let (state, receiver) = watch::channel(MachineState::Checking);
    let (actions_tx, actions) = mpsc::unbounded_channel();
    let machine = Machine {
        options,
        identity,
        state,
        actions,
        actions_tx: actions_tx.clone(),
        reconnect_attempt: None,
        update_tried: false,
        registration: None,
        daemon_version: None,
        pinned: None,
    };
    runtime.spawn(machine.run());
    MachineHandle {
        state: receiver,
        actions: actions_tx,
    }
}

enum Next {
    Advance,
    Wait,
    Stop,
}

enum Wake {
    Action(Option<MachineAction>),
    Probe,
}

impl Machine {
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
            next = match self.current() {
                MachineState::Ready { client, .. } => {
                    let wake = tokio::select! {
                        action = self.actions.recv() => Wake::Action(action),
                        _ = tokio::time::sleep(PROBE_INTERVAL) => Wake::Probe,
                    };
                    match wake {
                        Wake::Action(Some(action)) => self.act(action).await,
                        Wake::Action(None) => return,
                        Wake::Probe => match probe(client.base().to_owned(), client.http().clone()).await {
                            Ok(_) => Next::Wait,
                            Err(_) => self.lost(format!("{} stopped answering.", self.options.label)),
                        },
                    }
                }
                MachineState::Unreachable(Unreachable {
                    retry_at: Some(retry_at), ..
                }) => tokio::select! {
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
        self.retry_later(Unreachable::new(message));
        Next::Wait
    }

    /// Unreachable after being connected: tried again by itself, backing off.
    fn retry_later(&mut self, mut unreachable: Unreachable) {
        let attempt = self.reconnect_attempt.unwrap_or(0);
        let delay = RECONNECT_DELAYS[attempt.min(RECONNECT_DELAYS.len() - 1)];
        self.reconnect_attempt = Some(attempt + 1);
        unreachable.retry_at = Some(Instant::now() + Duration::from_secs(delay));
        self.set(MachineState::Unreachable(unreachable));
    }

    async fn act(&mut self, action: MachineAction) -> Next {
        match action {
            MachineAction::Close => {
                if let Some(registration) = self.registration.take() {
                    registration.abort();
                }
                Next::Stop
            }
            MachineAction::Retry => Next::Advance,
            MachineAction::Lost(message) => {
                let current = self.current();
                if current.ready() || current.reconnecting() {
                    self.lost(message)
                } else {
                    Next::Wait
                }
            }
            MachineAction::Install => {
                let Some(release) = self.options.release.clone() else {
                    return Next::Wait;
                };
                // The service is started by the Start step.
                let script = match install_script(&release, false) {
                    Ok(script) => script,
                    Err(error) => {
                        self.set(MachineState::failed(error, None));
                        return Next::Wait;
                    }
                };
                self.set(MachineState::Setup(Setup::Installing { step: None }));
                let state = self.state.clone();
                let mut lines: Vec<String> = Vec::new();
                let on_line = |line: &str| {
                    lines.push(line.to_owned());
                    let step = line.trim();
                    if !step.is_empty() {
                        state.send_replace(MachineState::Setup(Setup::Installing {
                            step: Some(step.chars().take(160).collect()),
                        }));
                    }
                };
                let shell = DaemonCli::local("/bin/sh".into());
                let args = ["-c", script.as_str()];
                let run = shell.stream(&args, on_line);
                // Downloading can hang (a network that reaches GitHub only through a proxy).
                let code = tokio::time::timeout(INSTALL_TIMEOUT, run).await;
                let tail = lines[lines.len().saturating_sub(30)..].join("\n");
                let details = (!tail.trim().is_empty()).then_some(tail);
                let last = lines.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default();
                let message = match code {
                    Ok(Some(0)) => return Next::Advance,
                    Err(_) => format!(
                        "Installing Cotta on {} didn't finish within {} minutes. If it reaches GitHub only through a proxy, install Cotta by hand.",
                        self.options.label,
                        INSTALL_TIMEOUT.as_secs() / 60
                    ),
                    Ok(_) => format!("Installing the Cotta daemon failed: {last}"),
                };
                self.set(MachineState::failed(message, details));
                Next::Wait
            }
            MachineAction::Start => self.start().await,
            MachineAction::Register => {
                self.register(false);
                Next::Wait
            }
            MachineAction::Reregister => {
                self.register(true);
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
        if matches!(self.current(), MachineState::Unreachable(Unreachable { starting: true, .. })) {
            return Next::Wait;
        }
        let stopped = |message: String, details: Option<String>, starting: bool| {
            MachineState::Unreachable(Unreachable {
                details,
                can_start: true,
                starting,
                ..Unreachable::new(message)
            })
        };
        self.set(stopped(format!("Starting Cotta on {}…", self.options.label), None, true));
        let args: Vec<&str> = self.options.start_args.iter().map(String::as_str).collect();
        let output = self.options.cli.run(&args).await;
        if !output.ok() {
            self.set(stopped(
                format!("Starting the Cotta daemon failed: {}", output.last_line()),
                output.tail(30),
                false,
            ));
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
        self.set(stopped(
            format!(
                "The Cotta daemon on {} did not start within {} seconds.",
                self.options.label,
                START_TIMEOUT.as_secs()
            ),
            details.tail(40),
            false,
        ));
        Next::Wait
    }

    /// Runs `cotta register` (`--replace` for a machine its account lost) and approves its code for the app's
    /// account, or without one opens its approval link in the browser; the step ends when the command does.
    fn register(&mut self, replace: bool) {
        let fingerprint = match (self.current(), replace) {
            (MachineState::Setup(Setup::Unregistered { fingerprint }), false)
            | (MachineState::Setup(Setup::NotOnAccount { fingerprint, .. }), true) => fingerprint,
            _ => return,
        };
        if self.registration.is_some() {
            return;
        }
        // An older daemon registers only while it has no record: moved aside, the machine is registered as new.
        if replace
            && self
                .daemon_version
                .as_deref()
                .is_some_and(|v| compare_versions(v, REPLACE_SINCE).is_lt())
        {
            self.set(MachineState::failed(
                format!(
                    "Cotta on {} is too old to register again from here. On {0}, set its old registration aside:\n{RESET_RECORD}\nthen Retry: the app registers it to your account.",
                    self.options.label
                ),
                None,
            ));
            return;
        }
        let account = self.options.account.clone();
        if !account.signed_in() {
            return;
        }
        self.set(MachineState::Setup(Setup::Registering {
            fingerprint: fingerprint.clone(),
            user_code: None,
            verification_url: None,
        }));
        let (cli, name, state, open, actions, label) = (
            self.options.cli.clone(),
            self.options.register_name.clone(),
            self.state.clone(),
            self.options.open_url.clone(),
            self.actions_tx.clone(),
            self.options.label.clone(),
        );
        self.registration = Some(tokio::spawn(async move {
            let on_code = |user_code: Option<String>, url: &str| {
                state.send_replace(MachineState::Setup(Setup::Registering {
                    fingerprint: fingerprint.clone(),
                    user_code: user_code.clone(),
                    verification_url: Some(url.to_owned()),
                }));
                if user_code.is_none() {
                    open(url.to_owned());
                }
            };
            match register(&cli, &account, name.as_deref(), replace, &label, on_code).await {
                Ok(()) => {
                    let _ = actions.send(MachineAction::Retry);
                }
                Err((message, details)) => {
                    state.send_replace(MachineState::failed(message, details));
                }
            }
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
            // Lost after being connected: tried again by itself.
            MachineState::Unreachable(unreachable) if self.reconnect_attempt.is_some() && !unreachable.can_start => {
                self.retry_later(unreachable)
            }
            state => {
                if state.ready() {
                    self.reconnect_attempt = None;
                }
                let unregistered = matches!(state, MachineState::Setup(Setup::Unregistered { .. }));
                self.set(state);
                // Signed in, registering needs nothing from the user.
                if unregistered {
                    self.register(false);
                }
            }
        }
    }

    /// The machine's place on the chain (`state`), taking the automatic steps (updating, signing in).
    async fn connect(&mut self) -> MachineState {
        if !self.options.account.signed_in() {
            return MachineState::SignedOut;
        }
        let cli = &self.options.cli;
        let installed = match cli.available().await {
            Ok(installed) => installed,
            Err(error) => return MachineState::failed(error, None),
        };
        if !installed {
            let release = self.options.release.as_deref();
            let command = release.and_then(|r| install_script(r, true).ok());
            return MachineState::Setup(Setup::NotInstalled {
                can_install: release.is_some(),
                command,
            });
        }
        let mut status = match cli.status().await {
            Ok(status) => status,
            Err(error) => return MachineState::failed(error, None),
        };
        if !status.running || status.url.is_none() {
            return MachineState::Unreachable(Unreachable {
                can_start: true,
                ..Unreachable::new(format!("Cotta isn't running on {}.", self.options.label))
            });
        }
        // This Mac's daemon follows the app, whatever its version: installed again here, without a session.
        if let Some(release) = self.options.release.clone()
            && compare_versions(&status.version, &release).is_lt()
            && !self.update_tried
        {
            self.update_tried = true;
            status = match self.update(status, &release).await {
                Ok(status) => status,
                Err(error) => return MachineState::failed(error, None),
            };
        }
        self.daemon_version = Some(status.version.clone());
        let Some(machine_id) = status.machine.machine_id.clone() else {
            return MachineState::Setup(Setup::Unregistered {
                fingerprint: status.machine.fingerprint,
            });
        };
        // Not known while the account can't be reached: the machine is used as before.
        if self.options.account.owns(&machine_id).await == Some(false) {
            return MachineState::Setup(Setup::NotOnAccount {
                machine_id,
                fingerprint: status.machine.fingerprint,
            });
        }
        // `cotta status` ran on this Mac: the trusted source of the machine's key.
        match self.known() {
            Some(known) if known.public_key != status.machine.public_key => {
                return MachineState::failed(
                    format!(
                        "{}: the Cotta identity changed (now {}, was {}). If it was reset on purpose, remove {} and retry.",
                        self.options.label,
                        status.machine.fingerprint,
                        known.fingerprint,
                        self.options.known_file.display()
                    ),
                    None,
                );
            }
            Some(_) => {}
            None => self.remember(&status),
        }
        // A daemon before the account's grants has no direct listener, and none for this app.
        if compare_versions(&status.version, MIN_DAEMON).is_lt() || status.direct.is_none() {
            return self.too_old(Some(status.version));
        }
        let (url, http) = match self.address(&status) {
            Ok(address) => address,
            Err(message) => return MachineState::Unreachable(Unreachable::new(message)),
        };
        let reached = match probe(url, http).await {
            Ok(reached) => reached,
            Err(error) => {
                return MachineState::Unreachable(Unreachable::new(format!(
                    "The Cotta daemon on {} doesn't answer: {error}",
                    self.options.label
                )));
            }
        };
        match fit(&reached.health, self.options.release.as_deref()) {
            Fit::DaemonTooOld => return self.too_old(reached.health.version),
            Fit::AppTooOld => {
                return MachineState::Incompatible(Incompatible::AppTooOld {
                    version: reached.health.version,
                });
            }
            // Updated above, once a run.
            Fit::Usable { .. } => {}
        }
        let machine = KnownMachine {
            fingerprint: status.machine.fingerprint.clone(),
        };
        let client = Arc::new(MachineClient::new(
            reached.url,
            reached.http,
            self.identity.clone(),
            machine,
            self.options.account.clone(),
        ));
        match client.sign_in().await {
            Ok(()) => {}
            // Its record went with the account's heartbeat answer (the machine was removed there) after `status` ran.
            Err(ClientError::Refused(code)) if code == "machine_not_registered" => {
                return MachineState::Setup(Setup::Unregistered {
                    fingerprint: status.machine.fingerprint,
                });
            }
            Err(ClientError::Refused(code)) if code == "wrong_account" => {
                return MachineState::Setup(Setup::NotOnAccount {
                    machine_id,
                    fingerprint: status.machine.fingerprint,
                });
            }
            Err(ClientError::Api { status: 404, .. }) => return self.too_old(Some(status.version)),
            Err(error @ (ClientError::Refused(_) | ClientError::Grant(_) | ClientError::WrongMachine)) => {
                return MachineState::NoAccess {
                    message: format!("Cotta could not sign in to the daemon on {}: {error}.", self.options.label),
                };
            }
            Err(error) => {
                return MachineState::Unreachable(Unreachable::new(format!(
                    "Signing in to the daemon on {} failed: {error}",
                    self.options.label
                )));
            }
        }
        MachineState::Ready {
            client,
            fingerprint: status.machine.fingerprint,
            machine_id: status.machine.machine_id,
        }
    }

    /// The daemon is older than this app works with (and updating it here, if tried, didn't help).
    fn too_old(&self, version: Option<String>) -> MachineState {
        MachineState::Incompatible(Incompatible::DaemonTooOld {
            version,
            command: self.options.release.as_deref().map(manual_install_command),
            details: None,
        })
    }

    /// Where the app reaches the daemon, and the HTTP client for it: its loopback TLS listener, pinned to the
    /// certificate it reports (`cotta status` ran here: the trusted source).
    fn address(&mut self, status: &DaemonStatus) -> Result<(String, reqwest::Client), String> {
        let direct = status
            .direct
            .as_ref()
            .ok_or_else(|| format!("The Cotta daemon on {} isn't listening for this app.", self.options.label))?;
        let loopback = direct.loopback_url.clone().ok_or_else(|| {
            format!(
                "The Cotta daemon on {} isn't listening on its loopback address.",
                self.options.label
            )
        })?;
        let http = match &self.pinned {
            Some((fingerprint, http)) if *fingerprint == direct.certificate_fingerprint => http.clone(),
            _ => {
                let http = crate::pin::pinned(&direct.certificate_fingerprint);
                self.pinned = Some((direct.certificate_fingerprint.clone(), http.clone()));
                http
            }
        };
        Ok((loopback, http))
    }

    /// Installs `release` and restarts the daemon on it, then waits for the new one to answer. A failure leaves the
    /// old daemon to connect to.
    async fn update(&self, status: DaemonStatus, release: &str) -> Result<DaemonStatus, String> {
        self.set(MachineState::Incompatible(Incompatible::Updating {
            from: status.version.clone(),
            to: release.to_owned(),
        }));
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
