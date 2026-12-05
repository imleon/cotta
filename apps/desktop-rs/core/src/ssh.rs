//! SSH through the system OpenSSH (desktop.md decision 12): the user's `~/.ssh/config`, agent, keys and jump hosts,
//! and no SSH secret kept by this app. Always non-interactive (`BatchMode`: keys or agent only) and strict about host
//! keys: a host is trusted when it is in `~/.ssh/known_hosts` or in Cotta's own known_hosts, where it lands only after
//! the user confirmed its fingerprints; a changed key is refused.
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use crate::cli::{CliOutput, DaemonCli};

/// The daemon's command on the host, as install.sh lays it out; not looked up on PATH, which SSH commands rarely get.
pub const REMOTE_COTTA: &str = r#""$HOME/.cotta/current/bin/cotta""#;

/// Prints the daemon's service status and last log lines, for one that did not start.
pub const DIAGNOSE: &str = r#""$HOME/.cotta/current/bin/cotta" service status 2>&1; echo; echo "--- ~/.cotta/cotta.log (last 20 lines)"; tail -n 20 "$HOME/.cotta/cotta.log" 2>&1"#;

/// Whether a destination is something to hand to `ssh`: a `~/.ssh/config` alias, `user@host` or
/// `ssh://user@host:port`; not an option, no spaces or control characters.
pub fn valid_destination(destination: &str) -> bool {
    !destination.is_empty() && !destination.starts_with('-') && !destination.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// One argument quoted for the remote shell (sh, bash, zsh and fish all read `'…'` with `'\''` the same way).
pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    HostUnknown,
    HostChanged,
    Auth,
    Other,
}

/// Explains a failed `ssh` run from what it printed.
pub fn ssh_failure(stderr: &str, destination: &str) -> (FailureKind, String) {
    if stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") || (stderr.contains("Host key for") && stderr.contains("has changed")) {
        return (
            FailureKind::HostChanged,
            format!("The SSH host key of {destination} changed. Cotta doesn't connect until you check why and fix ~/.ssh/known_hosts."),
        );
    }
    if stderr.contains("Host key verification failed") || (stderr.contains("No ") && stderr.contains("host key is known for")) {
        return (
            FailureKind::HostUnknown,
            format!("The SSH host key of {destination} isn't known yet."),
        );
    }
    if stderr.contains("Permission denied") || stderr.contains("Too many authentication failures") {
        return (
            FailureKind::Auth,
            format!(
                "SSH to {destination} needs a key: Cotta signs in only with keys or ssh-agent, not passwords. Set up key login (ssh-copy-id) and retry."
            ),
        );
    }
    let line = stderr
        .trim()
        .lines()
        .rfind(|l| !l.starts_with("Pseudo-terminal") && !l.starts_with("Warning: Permanently added"))
        .unwrap_or_default();
    let message = if line.is_empty() {
        format!("SSH to {destination} failed.")
    } else {
        format!("SSH to {destination} failed: {line}")
    };
    (FailureKind::Other, message)
}

/// Whether the host key is trusted.
#[derive(Clone, Debug)]
pub enum HostCheck {
    Trusted,
    /// Not known yet: its keys as received over SSH (known_hosts lines) and their fingerprints, for the user to
    /// confirm.
    Unknown {
        fingerprints: Vec<String>,
        entries: String,
    },
    Failed(String),
}

#[derive(Clone, Debug)]
pub struct Ssh {
    pub destination: String,
    /// Cotta's own known_hosts, for hosts confirmed in this app.
    pub known_hosts: PathBuf,
    /// The user's known_hosts, also trusted.
    pub user_known_hosts: String,
    pub ssh: PathBuf,
    pub keygen: PathBuf,
}

impl Ssh {
    pub fn new(destination: &str, known_hosts: PathBuf) -> Result<Ssh, String> {
        if !valid_destination(destination) {
            return Err(format!("Not an SSH destination: {destination}"));
        }
        // Development builds can point at another ssh (a test double).
        let from_env = |name: &str, default: &str| {
            crate::paths::development()
                .then(|| std::env::var_os(name))
                .flatten()
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(default))
        };
        Ok(Ssh {
            destination: destination.to_owned(),
            known_hosts,
            user_known_hosts: "~/.ssh/known_hosts".to_owned(),
            ssh: from_env("COTTA_DESKTOP_SSH", "/usr/bin/ssh"),
            keygen: from_env("COTTA_DESKTOP_SSH_KEYGEN", "/usr/bin/ssh-keygen"),
        })
    }

    /// Options for every connection: no prompts, strict host keys from both known_hosts files.
    pub fn base_args(&self) -> Vec<String> {
        let files = format!("\"{}\" \"{}\"", self.user_known_hosts, self.known_hosts.display());
        [
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            &format!("UserKnownHostsFile={files}"),
            "-o",
            "ConnectTimeout=15",
        ]
        .map(str::to_owned)
        .to_vec()
    }

    /// Arguments to run `command` (a remote shell command line) on the host.
    pub fn command_args(&self, command: &str) -> Vec<String> {
        let mut args = self.base_args();
        args.extend(["-T".to_owned(), self.destination.clone(), command.to_owned()]);
        args
    }

    pub async fn run(&self, args: &[String]) -> CliOutput {
        let program = DaemonCli::local(self.ssh.clone());
        program.run(&args.iter().map(String::as_str).collect::<Vec<_>>()).await
    }

    /// Runs `command` (a remote shell command line) on the host, calling `on_line` for each line it prints; its exit
    /// code (255: ssh itself failed, see `explain`).
    pub async fn stream(&self, command: &str, on_line: impl FnMut(&str)) -> Option<i32> {
        let args = self.command_args(command);
        DaemonCli::local(self.ssh.clone())
            .stream(&args.iter().map(String::as_str).collect::<Vec<_>>(), on_line)
            .await
    }

    /// What a failure of `ssh` itself (exit 255) printing `stderr` means.
    pub fn explain(&self, stderr: &str) -> String {
        ssh_failure(stderr, &self.destination).1
    }

    /// `run`, with a failure of `ssh` itself (exit 255) explained.
    async fn run_explained(&self, command: &str) -> CliOutput {
        let mut output = self.run(&self.command_args(command)).await;
        if matches!(output.code, Some(255) | None) {
            output.stderr = ssh_failure(&output.stderr, &self.destination).1;
        }
        output
    }

    /// Whether the host key is trusted; if it is unknown, fetches its keys for the user to confirm.
    pub async fn check_host(&self) -> HostCheck {
        let first = self.run(&self.command_args("exit 0")).await;
        if first.ok() {
            return HostCheck::Trusted;
        }
        let (kind, message) = ssh_failure(&first.stderr, &self.destination);
        // A changed key, login without a key, an unreachable host: nothing to confirm.
        if kind != FailureKind::HostUnknown {
            return HostCheck::Failed(message);
        }
        // The keys, taken the way ssh itself reaches the host (aliases, ProxyJump, ports), into a scratch file only.
        let scratch = std::env::temp_dir().join(format!("cotta-hostkey-{}", uuid::Uuid::new_v4()));
        if std::fs::create_dir(&scratch).is_err() {
            return HostCheck::Failed(message);
        }
        let file = scratch.join("known_hosts");
        let args = [
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            &format!("UserKnownHostsFile=\"{}\"", file.display()),
            "-o",
            "GlobalKnownHostsFile=/dev/null",
            "-o",
            "ConnectTimeout=15",
            "-T",
            &self.destination,
            "exit 0",
        ]
        .map(str::to_owned);
        self.run(&args).await;
        let entries = std::fs::read_to_string(&file).unwrap_or_default();
        let listed = DaemonCli::local(self.keygen.clone())
            .run(&["-l", "-f", &file.to_string_lossy()])
            .await;
        let _ = std::fs::remove_dir_all(&scratch);
        if entries.trim().is_empty() {
            return HostCheck::Failed(message);
        }
        HostCheck::Unknown {
            fingerprints: parse_fingerprints(&listed.stdout),
            entries,
        }
    }

    /// Adds host keys the user confirmed to Cotta's known_hosts.
    pub fn trust(&self, entries: &str) -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = self.known_hosts.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(&self.known_hosts)?;
        file.write_all(entries.as_bytes())?;
        if !entries.ends_with('\n') {
            file.write_all(b"\n")?;
        }
        Ok(())
    }

    /// The daemon's `cotta` command on the host.
    pub fn cli(&self) -> DaemonCli {
        let mut prefix = self.base_args();
        prefix.extend(["-T".to_owned(), self.destination.clone()]);
        DaemonCli {
            program: self.ssh.clone(),
            prefix,
            env: Vec::new(),
            remote: Some(self.destination.clone()),
        }
    }

    /// The daemon's service status and last log lines on the host.
    pub async fn diagnose(&self) -> CliOutput {
        self.run_explained(&format!("sh -c {}", shell_quote(DIAGNOSE))).await
    }

    /// A local port forwarded to the daemon's `remote_port` on the host (`ssh -N -L`), once it listens.
    pub async fn tunnel(&self, remote_port: u16, preferred: Option<u16>) -> Result<Tunnel, String> {
        for attempt in 0..3 {
            let port = match preferred.filter(|p| attempt == 0 && port_free(*p)) {
                Some(port) => port,
                None => free_port().map_err(|e| format!("Could not find a free local port for the SSH tunnel: {e}"))?,
            };
            let mut args = self.base_args();
            args.extend(
                [
                    "-N",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-o",
                    "ServerAliveInterval=5",
                    "-o",
                    "ServerAliveCountMax=3",
                    "-L",
                    &format!("127.0.0.1:{port}:127.0.0.1:{remote_port}"),
                    &self.destination,
                ]
                .map(str::to_owned),
            );
            let mut child = Command::new(&self.ssh)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| format!("Could not run ssh: {e}"))?;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            let listening = loop {
                if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                    break true;
                }
                if matches!(child.try_wait(), Ok(Some(_))) || tokio::time::Instant::now() > deadline {
                    break false;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            };
            if listening {
                return Ok(Tunnel { child, port });
            }
            let _ = child.start_kill();
            let mut stderr = String::new();
            if let Some(mut pipe) = child.stderr.take() {
                let _ = tokio::time::timeout(Duration::from_secs(1), pipe.read_to_string(&mut stderr)).await;
            }
            // Another process took the port between choosing and binding it: try another.
            if stderr.contains("Address already in use") || stderr.contains("cannot listen to port") {
                continue;
            }
            return Err(if stderr.trim().is_empty() {
                format!("Could not open the SSH tunnel to {}.", self.destination)
            } else {
                ssh_failure(&stderr, &self.destination).1
            });
        }
        Err(format!(
            "Could not find a free local port for the SSH tunnel to {}.",
            self.destination
        ))
    }
}

/// `ssh-keygen -l` lines as `ED25519 SHA256:…`.
fn parse_fingerprints(listed: &str) -> Vec<String> {
    listed
        .lines()
        .filter_map(|line| {
            let hash = line.split_whitespace().find(|w| w.starts_with("SHA256:"))?;
            let kind = line.trim_end().rsplit_once('(')?.1.trim_end_matches(')');
            Some(format!("{kind} {hash}"))
        })
        .collect()
}

/// An open `ssh -N -L` forward; the ssh process ends when it is dropped.
pub struct Tunnel {
    child: Child,
    pub port: u16,
}

impl Tunnel {
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Whether ssh still runs.
    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Waits until ssh exits; what it said, explained.
    pub async fn exited(&mut self, destination: &str) -> String {
        let _ = self.child.wait().await;
        let mut stderr = String::new();
        if let Some(mut pipe) = self.child.stderr.take() {
            let _ = tokio::time::timeout(Duration::from_secs(1), pipe.read_to_string(&mut stderr)).await;
        }
        if stderr.trim().is_empty() {
            format!("The SSH connection to {destination} closed.")
        } else {
            ssh_failure(&stderr, destination).1
        }
    }
}

fn free_port() -> std::io::Result<u16> {
    Ok(std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

fn port_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_destinations() {
        assert!(valid_destination("tw"));
        assert!(valid_destination("me@host.example"));
        assert!(valid_destination("ssh://me@host:2222"));
        assert!(!valid_destination("-oProxyCommand=x"));
        assert!(!valid_destination("a b"));
        assert!(!valid_destination(""));
        assert!(!valid_destination("a\nb"));
    }

    #[test]
    fn quotes_for_the_remote_shell() {
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
        assert_eq!(shell_quote("a b"), "'a b'");
    }

    #[test]
    fn explains_failures() {
        let (kind, _) = ssh_failure("Host key verification failed.\r\n", "tw");
        assert_eq!(kind, FailureKind::HostUnknown);
        let (kind, _) = ssh_failure("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", "tw");
        assert_eq!(kind, FailureKind::HostChanged);
        let (kind, _) = ssh_failure("me@tw: Permission denied (publickey).", "tw");
        assert_eq!(kind, FailureKind::Auth);
        let (kind, message) = ssh_failure("ssh: connect to host tw port 22: Connection refused\n", "tw");
        assert_eq!(kind, FailureKind::Other);
        assert!(message.ends_with("Connection refused"));
    }

    #[test]
    fn reads_fingerprints() {
        let listed = "256 SHA256:abcDEF tw (ED25519)\n3072 SHA256:xyz tw (RSA)\n";
        assert_eq!(parse_fingerprints(listed), vec!["ED25519 SHA256:abcDEF", "RSA SHA256:xyz"]);
    }
}
