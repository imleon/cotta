//! One machine's connection, from installed to connected: the daemon on this Mac (or a development checkout's), over
//! its loopback TLS listener, or one reached over SSH through a tunnel. It runs as a task on the core's runtime; the app sends actions and watches
//! its state.
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};

use crate::cli::{DaemonCli, DaemonStatus};
use crate::client::{ClientError, KnownMachine, MachineClient};
use crate::cloud::Cloud;
use crate::identity::ClientIdentity;
use crate::ssh::{DIAGNOSE, HostCheck, Ssh, Tunnel};
use crate::state::{MachineAction, MachineState, compare_versions};

const START_TIMEOUT: Duration = Duration::from_secs(120);
/// How long an install may take (downloading the daemon) before it is given up.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const RECONNECT_DELAYS: [u64; 5] = [1, 2, 5, 10, 30];
const REPOSITORY: &str = "imleon/cotta";
/// The first daemon with `cotta register --replace`.
const REPLACE_SINCE: &str = "0.2.0-alpha.23";
/// Sets a machine's registration aside, for daemons before `--replace`.
pub(crate) const RESET_RECORD: &str = "mv ~/.cotta/identity/machine.json ~/.cotta/identity/machine.json.old";

/// How the app reaches the machine.
pub enum Via {
    /// The daemon on this Mac, at its loopback address, pinned to the certificate `cotta status` reports.
    Local,
    /// Over SSH: commands run through `ssh`, and the API through a forwarded port.
    Ssh(Ssh),
}

pub struct MachineOptions {
    pub via: Via,
    pub cli: DaemonCli,
    /// "This Mac", or the SSH destination, in messages.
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
    http: reqwest::Client,
    state: watch::Sender<MachineState>,
    actions: mpsc::UnboundedReceiver<MachineAction>,
    actions_tx: mpsc::UnboundedSender<MachineAction>,
    reconnect_attempt: Option<usize>,
    /// The release an update was tried for in this run, so a failed one isn't retried in a loop.
    update_tried: bool,
    registration: Option<tokio::task::JoinHandle<()>>,
    /// SSH: the host key was found trusted in this run.
    host_trusted: bool,
    /// SSH: the host keys shown for the user to confirm.
    pending_hosts: Option<String>,
    /// SSH: the forward to the daemon, and the remote port it goes to.
    tunnel: Option<(Tunnel, u16)>,
    /// SSH: the local port last used, kept across reconnects when free.
    tunnel_port: Option<u16>,
    /// The daemon's version, as `cotta status` last reported it.
    daemon_version: Option<String>,
    /// This Mac: the client pinned to the daemon's certificate, and that certificate.
    pinned: Option<(String, reqwest::Client)>,
}

pub fn spawn_machine(runtime: &tokio::runtime::Handle, identity: Arc<ClientIdentity>, options: MachineOptions) -> MachineHandle {
    let (state, receiver) = watch::channel(MachineState::Checking);
    let (actions_tx, actions) = mpsc::unbounded_channel();
    let http = reqwest::Client::builder().no_proxy().build().expect("http client");
    let machine = Machine {
        options,
        identity,
        http,
        state,
        actions,
        actions_tx: actions_tx.clone(),
        reconnect_attempt: None,
        update_tried: false,
        registration: None,
        host_trusted: false,
        pending_hosts: None,
        tunnel: None,
        tunnel_port: None,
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
    TunnelClosed(String),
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
                    let wake = {
                        let label = self.options.label.clone();
                        let (actions, tunnel) = (&mut self.actions, &mut self.tunnel);
                        tokio::select! {
                            action = actions.recv() => Wake::Action(action),
                            _ = tokio::time::sleep(PROBE_INTERVAL) => Wake::Probe,
                            message = async {
                                match tunnel.as_mut() {
                                    Some((tunnel, _)) => tunnel.exited(&label).await,
                                    None => std::future::pending().await,
                                }
                            } => Wake::TunnelClosed(message),
                        }
                    };
                    match wake {
                        Wake::Action(Some(action)) => self.act(action).await,
                        Wake::Action(None) => return,
                        Wake::TunnelClosed(message) => self.lost(message),
                        Wake::Probe => {
                            let health = client
                                .http()
                                .get(format!("{}/api/v2/machine/health", client.base()))
                                .timeout(PROBE_TIMEOUT)
                                .send()
                                .await;
                            match health {
                                Ok(response) if response.status().is_success() => Next::Wait,
                                Ok(response) => self.lost(format!("{} answered {}.", self.options.label, response.status())),
                                Err(_) => self.lost(format!("{} stopped answering.", self.options.label)),
                            }
                        }
                    }
                }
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
        // A tunnel whose network went away keeps accepting connections that never answer: opened again.
        self.tunnel = None;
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
            MachineAction::Close => {
                if let Some(registration) = self.registration.take() {
                    registration.abort();
                }
                Next::Stop
            }
            MachineAction::Retry => Next::Advance,
            MachineAction::TrustHost => {
                if let (Via::Ssh(ssh), Some(entries)) = (&self.options.via, self.pending_hosts.take())
                    && let Err(error) = ssh.trust(&entries)
                {
                    self.set(MachineState::Error {
                        message: format!("Cotta could not keep the host key: {error}"),
                        details: None,
                    });
                    return Next::Wait;
                }
                Next::Advance
            }
            MachineAction::Lost(message) => match self.current() {
                MachineState::Ready { .. } | MachineState::Reconnecting { .. } => self.lost(message),
                _ => Next::Wait,
            },
            MachineAction::Install => {
                let Some(release) = self.options.release.clone() else {
                    return Next::Wait;
                };
                // The service is started by the Start step on this Mac; over SSH the install starts it.
                let script = match install_script(&release, matches!(self.options.via, Via::Ssh(_))) {
                    Ok(script) => script,
                    Err(error) => {
                        self.set(MachineState::Error {
                            message: error,
                            details: None,
                        });
                        return Next::Wait;
                    }
                };
                self.set(MachineState::Installing { step: None });
                let state = self.state.clone();
                let mut lines: Vec<String> = Vec::new();
                let on_line = |line: &str| {
                    lines.push(line.to_owned());
                    let step = line.trim();
                    if !step.is_empty() {
                        state.send_replace(MachineState::Installing {
                            step: Some(step.chars().take(160).collect()),
                        });
                    }
                };
                let run = async {
                    match &self.options.via {
                        Via::Local => DaemonCli::local("/bin/sh".into()).stream(&["-c", &script], on_line).await,
                        Via::Ssh(ssh) => ssh.stream(&format!("sh -c {}", crate::ssh::shell_quote(&script)), on_line).await,
                    }
                };
                // Downloading can hang (a machine that reaches GitHub only through a proxy its SSH commands don't get).
                let code = tokio::time::timeout(INSTALL_TIMEOUT, run).await;
                let tail = lines[lines.len().saturating_sub(30)..].join("\n");
                let details = (!tail.trim().is_empty()).then_some(tail);
                let last = lines.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default();
                let message = match code {
                    Ok(Some(0)) => return Next::Advance,
                    Err(_) => format!(
                        "Installing Cotta on {} didn't finish within {} minutes. If it reaches GitHub only through a proxy, note that commands over SSH don't load your shell profile: set the proxy in ~/.ssh/environment or install Cotta there by hand.",
                        self.options.label,
                        INSTALL_TIMEOUT.as_secs() / 60
                    ),
                    Ok(Some(255)) if let Via::Ssh(ssh) = &self.options.via => ssh.explain(&lines.join("\n")),
                    Ok(_) => format!("Installing the Cotta daemon failed: {last}"),
                };
                self.set(MachineState::Error { message, details });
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
        let details = match &self.options.via {
            Via::Local => DaemonCli::local("/bin/sh".into()).run(&["-c", DIAGNOSE]).await,
            Via::Ssh(ssh) => ssh.diagnose().await,
        };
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

    /// Runs `cotta register` (`--replace` for a machine its account lost) and approves its code for the app's
    /// account, or without one opens its approval link in the browser; the step ends when the command does.
    fn register(&mut self, replace: bool) {
        let fingerprint = match (self.current(), replace) {
            (MachineState::Unregistered { fingerprint }, false) | (MachineState::NotOnAccount { fingerprint, .. }, true) => fingerprint,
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
            self.set(MachineState::Error {
                message: format!(
                    "Cotta on {} is too old to register again from here. On {0}, set its old registration aside:\n{RESET_RECORD}\nthen Retry: the app registers it to your account.",
                    self.options.label
                ),
                details: None,
            });
            return;
        }
        let account = self.options.account.clone();
        if !account.signed_in() {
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
            let cloud_url = account.url().to_owned();
            let mut args = vec!["register", "--cloud", &cloud_url];
            if let Some(name) = &name {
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
                    state.send_replace(MachineState::Registering {
                        fingerprint: fingerprint.clone(),
                        user_code: user_code.clone(),
                        verification_url: Some(url.to_owned()),
                    });
                    match user_code {
                        Some(user_code) => {
                            let _ = code_tx.send(user_code);
                        }
                        None => open(url.to_owned()),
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
                refused = approve => {
                    state.send_replace(MachineState::Error { message: refused, details: None });
                    return;
                }
            };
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
                let unregistered = matches!(state, MachineState::Unregistered { .. });
                self.set(state);
                // Signed in, registering needs nothing from the user.
                if unregistered {
                    self.register(false);
                }
            }
            Err(message) if self.reconnect_attempt.is_some() => self.schedule_reconnect(message),
            Err(message) => self.set(MachineState::Error { message, details: None }),
        }
    }

    /// Works out the current step, taking the automatic ones (updating, signing in).
    async fn connect(&mut self) -> Result<MachineState, String> {
        if !self.options.account.signed_in() {
            self.tunnel = None;
            return Ok(MachineState::SignedOut);
        }
        if let Via::Ssh(ssh) = &self.options.via
            && !self.host_trusted
        {
            match ssh.check_host().await {
                HostCheck::Trusted => self.host_trusted = true,
                HostCheck::Unknown { fingerprints, entries } => {
                    self.pending_hosts = Some(entries);
                    return Ok(MachineState::HostUnknown { fingerprints });
                }
                HostCheck::Failed(message) => return Err(message),
            }
        }
        let cli = &self.options.cli;
        if !cli.available().await? {
            let release = self.options.release.as_deref();
            let command = match &self.options.via {
                Via::Local => release.and_then(|r| install_script(r, true).ok()),
                Via::Ssh(_) => release.map(manual_install_command),
            };
            return Ok(MachineState::NotInstalled {
                can_install: release.is_some(),
                command,
            });
        }
        let mut status = cli.status().await?;
        if !status.running || status.url.is_none() {
            self.tunnel = None;
            return Ok(MachineState::NotRunning);
        }
        // This Mac's daemon follows the app; machines elsewhere are updated by the user.
        if let (Via::Local, Some(release)) = (&self.options.via, self.options.release.clone())
            && compare_versions(&status.version, &release).is_lt()
            && !self.update_tried
        {
            self.update_tried = true;
            status = self.update(status, &release).await?;
        }
        self.daemon_version = Some(status.version.clone());
        let Some(machine_id) = status.machine.machine_id.clone() else {
            return Ok(MachineState::Unregistered {
                fingerprint: status.machine.fingerprint,
            });
        };
        // Not known while the account can't be reached: the machine is used as before.
        if self.options.account.owns(&machine_id).await == Some(false) {
            return Ok(MachineState::NotOnAccount {
                machine_id,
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
        // Older daemons don't have Machine API v2, and answer its paths 401 (not 404) before any sign-in.
        if compare_versions(&status.version, MIN_DAEMON).is_lt() {
            return Err(too_old(&self.options.label, &status.version));
        }
        let (url, http) = self.address(&status).await?;
        let machine = KnownMachine {
            fingerprint: status.machine.fingerprint.clone(),
        };
        let client = Arc::new(MachineClient::new(
            url,
            http,
            self.identity.clone(),
            machine,
            self.options.account.clone(),
        ));
        match client.sign_in().await {
            Ok(()) => {}
            // Its record went with the account's heartbeat answer (the machine was removed there) after `status` ran.
            Err(ClientError::Refused(code)) if code == "machine_not_registered" => {
                return Ok(MachineState::Unregistered {
                    fingerprint: status.machine.fingerprint,
                });
            }
            Err(ClientError::Refused(code)) if code == "wrong_account" => {
                return Ok(MachineState::NotOnAccount {
                    machine_id,
                    fingerprint: status.machine.fingerprint,
                });
            }
            Err(ClientError::Api { status: 404, .. }) => {
                return Err(too_old(&self.options.label, &status.version));
            }
            Err(error) => return Err(format!("Signing in to the daemon on {} failed: {error}", self.options.label)),
        }
        Ok(MachineState::Ready {
            client,
            fingerprint: status.machine.fingerprint,
            machine_id: status.machine.machine_id,
        })
    }

    /// Where the app reaches the daemon, and the HTTP client for it: on this Mac its loopback TLS listener, pinned to
    /// the certificate it reports (`cotta status` ran here: the trusted source); over SSH a tunnel to it.
    async fn address(&mut self, status: &DaemonStatus) -> Result<(String, reqwest::Client), String> {
        let url = status.url.clone().unwrap_or_default();
        let Via::Ssh(ssh) = &self.options.via else {
            let direct = status
                .direct
                .as_ref()
                .ok_or_else(|| too_old(&self.options.label, &status.version))?;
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
            return Ok((loopback, http));
        };
        let port = url::Url::parse(&url)
            .ok()
            .and_then(|u| u.port())
            .ok_or_else(|| format!("{} reported its daemon at {url}, which has no port.", self.options.label))?;
        if let Some((tunnel, remote)) = &mut self.tunnel
            && *remote == port
            && tunnel.alive()
        {
            return Ok((tunnel.url(), self.http.clone()));
        }
        self.tunnel = None;
        let tunnel = ssh.tunnel(port, self.tunnel_port).await?;
        let address = tunnel.url();
        self.tunnel_port = Some(tunnel.port);
        self.tunnel = Some((tunnel, port));
        Ok((address, self.http.clone()))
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

/// The daemon is older than this app talks to.
fn too_old(label: &str, version: &str) -> String {
    format!("The Cotta daemon on {label} ({version}) is too old for this app. Update it to this app's release.")
}

/// The first with Machine API v2; the account's access grants came after it, without a version of their own yet (a
/// daemon without them doesn't report its loopback address).
pub const MIN_DAEMON: &str = "0.2.0-alpha.22";
