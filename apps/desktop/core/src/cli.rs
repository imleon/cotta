//! Running a machine's `cotta` command: on this Mac directly, or over SSH.
use std::path::PathBuf;
use std::process::Stdio;

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Clone, Debug)]
pub struct CliOutput {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl CliOutput {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }

    /// The last line it printed (stderr first), for an error message.
    pub fn last_line(&self) -> String {
        let text = if self.stderr.trim().is_empty() {
            self.stdout.trim()
        } else {
            self.stderr.trim()
        };
        text.lines()
            .last()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("exit {}", self.code.map_or("?".to_owned(), |c| c.to_string())))
    }

    /// Its last `lines` lines, stdout then stderr, for an error's details.
    pub fn tail(&self, lines: usize) -> Option<String> {
        let text = format!("{}\n{}", self.stdout.trim(), self.stderr.trim());
        let text = text.trim();
        if text.is_empty() {
            return None;
        }
        let all: Vec<&str> = text.lines().collect();
        Some(all[all.len().saturating_sub(lines)..].join("\n"))
    }
}

/// `cotta status --json` (crates/cotta-daemon/src/control.rs).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatus {
    /// The installed `cotta`'s version (an install replaces it before the daemon restarts).
    pub version: String,
    pub running: bool,
    pub url: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    pub machine: StatusMachine,
    /// Direct connections; none from a daemon before the account's access grants.
    #[serde(default)]
    pub direct: Option<StatusDirect>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusDirect {
    /// Where the app on the same machine connects (`https://127.0.0.1:<port>`), while the daemon listens there.
    pub loopback_url: Option<String>,
    pub certificate_fingerprint: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusMachine {
    pub public_key: String,
    pub fingerprint: String,
    pub machine_id: Option<String>,
}

/// How a `cotta` command line is run: `program` followed by `prefix`, then the arguments.
#[derive(Clone, Debug)]
pub struct DaemonCli {
    pub program: PathBuf,
    pub prefix: Vec<String>,
    /// Extra environment (a development daemon's database).
    pub env: Vec<(String, String)>,
    /// Over SSH to this destination: `program` is ssh, and the arguments go to the host's `cotta` as one quoted
    /// command line.
    pub remote: Option<String>,
}

impl DaemonCli {
    pub fn local(program: PathBuf) -> DaemonCli {
        DaemonCli {
            program,
            prefix: Vec::new(),
            env: Vec::new(),
            remote: None,
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.prefix);
        if self.remote.is_some() {
            let quoted: Vec<String> = args.iter().map(|a| crate::ssh::shell_quote(a)).collect();
            command.arg(format!("exec {} {}", crate::ssh::REMOTE_COTTA, quoted.join(" ")));
        } else {
            command.args(args);
        }
        command
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    /// Whether there is a `cotta` command to run; over SSH, an error when the host can't be reached.
    pub async fn available(&self) -> Result<bool, String> {
        let Some(destination) = &self.remote else {
            return Ok(self.program.exists());
        };
        let mut command = Command::new(&self.program);
        command
            .args(&self.prefix)
            .arg(format!("test -x {}", crate::ssh::REMOTE_COTTA))
            .stdin(Stdio::null())
            .kill_on_drop(true);
        match command.output().await {
            Ok(output) if output.status.code() == Some(255) || output.status.code().is_none() => {
                Err(crate::ssh::ssh_failure(&String::from_utf8_lossy(&output.stderr), destination).1)
            }
            Ok(output) => Ok(output.status.success()),
            Err(error) => Err(format!("Could not run ssh: {error}")),
        }
    }

    pub async fn run(&self, args: &[&str]) -> CliOutput {
        let mut output = self.run_raw(args).await;
        if let Some(destination) = &self.remote
            && matches!(output.code, Some(255) | None)
        {
            output.stderr = crate::ssh::ssh_failure(&output.stderr, destination).1;
        }
        output
    }

    async fn run_raw(&self, args: &[&str]) -> CliOutput {
        match self.command(args).output().await {
            Ok(output) => CliOutput {
                code: output.status.code(),
                stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            },
            Err(error) => CliOutput {
                code: None,
                stdout: String::new(),
                stderr: error.to_string(),
            },
        }
    }

    /// Runs a long command, calling `on_line` for each line it prints; returns its exit code.
    pub async fn stream(&self, args: &[&str], mut on_line: impl FnMut(&str)) -> Option<i32> {
        let mut command = self.command(args);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let Ok(mut child) = command.spawn() else { return None };
        let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut err = BufReader::new(child.stderr.take().unwrap()).lines();
        let (mut out_done, mut err_done) = (false, false);
        while !(out_done && err_done) {
            tokio::select! {
                line = out.next_line(), if !out_done => match line { Ok(Some(line)) => on_line(&line), _ => out_done = true },
                line = err.next_line(), if !err_done => match line { Ok(Some(line)) => on_line(&line), _ => err_done = true },
            }
        }
        child.wait().await.ok().and_then(|status| status.code())
    }

    pub async fn status(&self) -> Result<DaemonStatus, String> {
        let output = self.run(&["status", "--json"]).await;
        if !output.ok() {
            return Err(format!("cotta status failed: {}", output.last_line()));
        }
        let last = output.stdout.trim().lines().last().unwrap_or_default();
        serde_json::from_str(last).map_err(|_| "cotta status --json printed something unexpected; is the daemon up to date?".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An install that hangs (downloading through a missing proxy): its lines arrive as it goes, and giving up on it
    /// stops the process.
    #[tokio::test]
    async fn streams_lines_and_stops_a_command_given_up_on() {
        let marker = std::env::temp_dir().join(format!("cotta-stream-{}", uuid::Uuid::new_v4()));
        let script = format!("echo Downloading; sleep 2; touch {}", marker.display());
        let mut lines = Vec::new();
        let cli = DaemonCli::local("/bin/sh".into());
        let args = ["-c", script.as_str()];
        let started = std::time::Instant::now();
        let run = cli.stream(&args, |line| lines.push(line.to_owned()));
        assert!(tokio::time::timeout(std::time::Duration::from_millis(500), run).await.is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(lines, ["Downloading"]);
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        assert!(!marker.exists(), "the command kept running after it was given up on");
    }
}
