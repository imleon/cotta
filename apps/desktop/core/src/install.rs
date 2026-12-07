//! Installing Cotta on a machine over SSH: the only use of SSH (docs/next-generation/machine-lifecycle.md). In one go
//! it installs the app's release there (or updates an older one) as a login service, lets it listen for direct
//! connections at the address this Mac reaches it at, and registers it to the signed-in account, approving the code
//! itself. Then the machine is one of the account's, reached directly like any other: nothing of SSH stays.
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, watch};

use crate::cli::{CliOutput, DaemonCli, DaemonStatus};
use crate::cloud::Cloud;
use crate::machine::{install_script, register};
use crate::ssh::{HostCheck, Ssh, shell_quote};
use crate::state::compare_versions;

/// How long an install may take (downloading the daemon) before it is given up.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const START_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallState {
    /// Working: what it does now, and the latest line it printed.
    Step {
        step: String,
        line: Option<String>,
    },
    /// The host's SSH key isn't known yet: the user confirms these fingerprints (`InstallAction::TrustHost`).
    HostUnknown {
        fingerprints: Vec<String>,
    },
    /// `cotta register` runs there; the app approves its code for the account.
    Registering {
        user_code: Option<String>,
    },
    /// Installed, listening and on the account as `machine_id`.
    Done {
        machine_id: String,
    },
    Failed {
        message: String,
        details: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InstallAction {
    TrustHost,
    Retry,
}

pub struct InstallOptions {
    pub ssh: Ssh,
    /// The address this Mac reaches the machine at; none: the one SSH reached it at.
    pub listen: Option<String>,
    /// The release to install (the app's own); none in development, which installs nothing.
    pub release: Option<String>,
    pub account: Arc<Cloud>,
    pub open_url: Arc<dyn Fn(String) + Send + Sync>,
}

/// An install as the app follows it; dropping the handle doesn't stop it, `cancel` does.
pub struct InstallHandle {
    pub state: watch::Receiver<InstallState>,
    actions: mpsc::UnboundedSender<InstallAction>,
    task: tokio::task::AbortHandle,
}

impl InstallHandle {
    pub fn act(&self, action: InstallAction) {
        let _ = self.actions.send(action);
    }

    /// Stops it where it is (what ran on the machine stays).
    pub fn cancel(&self) {
        self.task.abort();
    }
}

impl Drop for InstallHandle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn spawn_install(runtime: &tokio::runtime::Handle, options: InstallOptions) -> InstallHandle {
    let (state, receiver) = watch::channel(InstallState::Step {
        step: format!("Connecting to {}…", options.ssh.destination),
        line: None,
    });
    let (actions_tx, actions) = mpsc::unbounded_channel();
    let task = runtime.spawn(Install { options, state, actions }.run());
    InstallHandle {
        state: receiver,
        actions: actions_tx,
        task: task.abort_handle(),
    }
}

/// Why an attempt stopped.
enum Stop {
    Failed(String, Option<String>),
    HostUnknown { fingerprints: Vec<String>, entries: String },
}

fn failed(message: impl Into<String>, output: Option<&CliOutput>) -> Stop {
    Stop::Failed(message.into(), output.and_then(|o| o.tail(30)))
}

struct Install {
    options: InstallOptions,
    state: watch::Sender<InstallState>,
    actions: mpsc::UnboundedReceiver<InstallAction>,
}

impl Install {
    fn step(&self, step: impl Into<String>) {
        self.state.send_replace(InstallState::Step {
            step: step.into(),
            line: None,
        });
    }

    fn name(&self) -> &str {
        &self.options.ssh.destination
    }

    async fn run(mut self) {
        loop {
            let stop = match self.attempt().await {
                Ok(machine_id) => {
                    self.state.send_replace(InstallState::Done { machine_id });
                    return;
                }
                Err(stop) => stop,
            };
            let entries = match stop {
                Stop::Failed(message, details) => {
                    self.state.send_replace(InstallState::Failed { message, details });
                    None
                }
                Stop::HostUnknown { fingerprints, entries } => {
                    self.state.send_replace(InstallState::HostUnknown { fingerprints });
                    Some(entries)
                }
            };
            match (self.actions.recv().await, entries) {
                (None, _) => return,
                (Some(InstallAction::TrustHost), Some(entries)) => {
                    if let Err(error) = self.options.ssh.trust(&entries) {
                        self.state.send_replace(InstallState::Failed {
                            message: format!("Cotta could not keep the host key: {error}"),
                            details: None,
                        });
                        if self.actions.recv().await.is_none() {
                            return;
                        }
                    }
                }
                _ => {}
            }
            self.step(format!("Connecting to {}…", self.name()));
        }
    }

    async fn status(&self, cli: &DaemonCli) -> Result<DaemonStatus, Stop> {
        cli.status().await.map_err(|message| failed(message, None))
    }

    /// Every step, from SSH to registered; the machine's id on the account.
    async fn attempt(&mut self) -> Result<String, Stop> {
        let ssh = self.options.ssh.clone();
        match ssh.check_host().await {
            HostCheck::Trusted => {}
            HostCheck::Unknown { fingerprints, entries } => return Err(Stop::HostUnknown { fingerprints, entries }),
            HostCheck::Failed(message) => return Err(failed(message, None)),
        }
        let cli = ssh.cli();
        let installed = cli.available().await.map_err(|message| failed(message, None))?;
        let version = if installed { Some(self.status(&cli).await?.version) } else { None };
        let release = self.options.release.clone();
        match (&release, &version) {
            (None, None) => {
                return Err(failed(
                    format!(
                        "Cotta isn't installed on {}, and a development build has no release to install. Install it there by hand.",
                        self.name()
                    ),
                    None,
                ));
            }
            (Some(release), version) if version.as_deref().is_none_or(|v| compare_versions(v, release).is_lt()) => {
                self.install(release).await?;
            }
            _ => {}
        }
        // The install starts the service; one installed earlier may not run.
        if !self.status(&cli).await?.running {
            self.step(format!("Starting Cotta on {}…", self.name()));
            let output = cli.run(&["service", "install"]).await;
            if !output.ok() {
                return Err(failed(
                    format!("Starting Cotta on {} failed: {}", self.name(), output.last_line()),
                    Some(&output),
                ));
            }
        }
        let status = self.wait_running(&cli).await?;
        if status.direct.is_none() {
            return Err(failed(
                format!(
                    "Cotta {} on {} is too old for direct connections. Update it there to this app's release.",
                    status.version,
                    self.name()
                ),
                None,
            ));
        }
        let listen = match self.options.listen.clone() {
            Some(listen) => listen,
            None => self.ssh_address().await?,
        };
        self.step(format!("Letting your apps connect to {} at {listen}…", self.name()));
        let output = cli.run(&["connect", "--listen", &listen]).await;
        if !output.ok() {
            return Err(failed(
                format!("Cotta on {} could not listen at {listen}: {}", self.name(), output.last_line()),
                Some(&output),
            ));
        }
        let status = self.status(&cli).await?;
        // On the account already (installed from another Mac, say): nothing to register.
        if let Some(machine_id) = &status.machine.machine_id
            && self.options.account.owns(machine_id).await == Some(true)
        {
            return Ok(machine_id.clone());
        }
        self.state.send_replace(InstallState::Registering { user_code: None });
        let (state, open) = (self.state.clone(), self.options.open_url.clone());
        let on_code = |user_code: Option<String>, url: &str| {
            if user_code.is_none() {
                open(url.to_owned());
            }
            state.send_replace(InstallState::Registering { user_code });
        };
        // Registered to an account that doesn't have it: registered again, replacing that.
        let replace = status.machine.machine_id.is_some();
        let name = self.name().to_owned();
        register(&cli, &self.options.account, None, replace, &name, on_code)
            .await
            .map_err(|(message, details)| Stop::Failed(message, details))?;
        self.status(&cli)
            .await?
            .machine
            .machine_id
            .ok_or_else(|| failed(format!("{} registered, but reports no machine id.", self.name()), None))
    }

    /// Installs `release` there as a login service (which restarts a running daemon on it).
    async fn install(&self, release: &str) -> Result<(), Stop> {
        let script = install_script(release, true).map_err(|message| failed(message, None))?;
        let step = format!("Installing Cotta {release} on {}…", self.name());
        self.step(&step);
        let state = self.state.clone();
        let mut lines: Vec<String> = Vec::new();
        let on_line = |line: &str| {
            lines.push(line.to_owned());
            if !line.trim().is_empty() {
                state.send_replace(InstallState::Step {
                    step: step.clone(),
                    line: Some(line.trim().chars().take(160).collect()),
                });
            }
        };
        let command = format!("sh -c {}", shell_quote(&script));
        let run = self.options.ssh.stream(&command, on_line);
        // Downloading can hang (a machine that reaches GitHub only through a proxy its SSH commands don't get).
        let code = tokio::time::timeout(INSTALL_TIMEOUT, run).await;
        let tail = lines[lines.len().saturating_sub(30)..].join("\n");
        let details = (!tail.trim().is_empty()).then_some(tail);
        let message = match code {
            Ok(Some(0)) => return Ok(()),
            Err(_) => format!(
                "Installing Cotta on {} didn't finish within {} minutes. If it reaches GitHub only through a proxy, note that commands over SSH don't load your shell profile: set the proxy in ~/.ssh/environment or install Cotta there by hand:\n{}",
                self.name(),
                INSTALL_TIMEOUT.as_secs() / 60,
                crate::machine::manual_install_command(release)
            ),
            Ok(Some(255)) => self.options.ssh.explain(&lines.join("\n")),
            Ok(_) => format!(
                "Installing Cotta on {} failed: {}",
                self.name(),
                lines.iter().rev().find(|l| !l.trim().is_empty()).cloned().unwrap_or_default()
            ),
        };
        Err(Stop::Failed(message, details))
    }

    /// Waits for the daemon there to answer (the first start indexes its sessions, which can take a while).
    async fn wait_running(&self, cli: &DaemonCli) -> Result<DaemonStatus, Stop> {
        let deadline = Instant::now() + START_TIMEOUT;
        loop {
            if let Ok(status) = cli.status().await
                && status.running
            {
                return Ok(status);
            }
            if Instant::now() > deadline {
                let diagnosis = self.options.ssh.diagnose().await;
                return Err(failed(
                    format!("Cotta on {} did not start within {} seconds.", self.name(), START_TIMEOUT.as_secs()),
                    Some(&diagnosis),
                ));
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// The machine's address that SSH reached it at (`SSH_CONNECTION`'s third field), for direct connections.
    async fn ssh_address(&self) -> Result<String, Stop> {
        let output = self.options.ssh.run(&self.options.ssh.command_args("echo $SSH_CONNECTION")).await;
        reached_address(&output.stdout).ok_or_else(|| {
            failed(
                format!(
                    "Cotta could not tell which address of {} SSH reached it at: enter the address this Mac reaches it at.",
                    self.name()
                ),
                Some(&output),
            )
        })
    }
}

/// The server address in `SSH_CONNECTION` (`client_ip client_port server_ip server_port`).
fn reached_address(ssh_connection: &str) -> Option<String> {
    let fields: Vec<&str> = ssh_connection.split_whitespace().collect();
    (fields.len() == 4).then(|| fields[2].to_owned())
}

#[cfg(test)]
mod tests {
    use super::reached_address;

    #[test]
    fn reads_the_address_ssh_reached() {
        assert_eq!(reached_address("10.0.0.2 52814 10.0.0.5 22\n"), Some("10.0.0.5".to_owned()));
        assert_eq!(reached_address("fe80::2 52814 fe80::5 22"), Some("fe80::5".to_owned()));
        assert_eq!(reached_address("\n"), None);
    }
}
