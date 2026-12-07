//! The daemon's side of the shim protocol (crates/cotta-shim/PROTOCOL.md, Claude mode): starts Claude Code under a
//! shim (`cotta shim claude …`) or takes over one a previous daemon started, and turns the connection into events
//! (numbered stdout lines, stderr, the exit) and commands (input, acknowledgements, signals). The shim keeps every
//! line until it is acknowledged, so a daemon that restarts gets again whatever it had not finished handling.
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::mpsc;

/// The shim protocols this daemon speaks: the current one, and (for one release after a change) the previous one.
pub const PROTOCOL: u32 = cotta_shim::PROTOCOL;
pub const PROTOCOL_MIN: u32 = 2;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_RETRY: Duration = Duration::from_millis(25);
/// macOS limits a unix socket path to 104 bytes (Linux 108).
const MAX_SOCKET_PATH: usize = 100;
/// A stdout line longer than this ends the connection (a turn's images, base64, stay well below).
pub const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;

/// How to start Claude Code under a new shim.
#[derive(Clone, Debug)]
pub struct Launch {
    /// The program that runs the shim and the arguments before its own: this binary and `shim`.
    pub shim: Vec<String>,
    pub socket_dir: PathBuf,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub command: String,
    pub args: Vec<String>,
}

/// What the shim says first on every connection.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Hello {
    pub shim: String,
    pub protocol: u32,
    pub mode: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub child_exited: Option<Exit>,
}

/// How Claude Code ended: an exit code, or a signal (by name, or its number).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Exit {
    #[serde(default)]
    pub code: Option<i32>,
    #[serde(default)]
    pub signal: Option<serde_json::Value>,
}

#[derive(Debug, PartialEq)]
pub enum Event {
    /// A line Claude Code wrote to stdout, numbered by the shim.
    Stdout {
        seq: u64,
        line: Vec<u8>,
    },
    Stderr(Vec<u8>),
    /// Claude Code exited; nothing follows.
    Exited(Exit),
    /// The connection ended before Claude Code did (the shim was killed, or this side let go).
    Lost(String),
}

#[derive(Clone, Copy, Debug)]
pub enum Signal {
    Term,
    Int,
    Kill,
}

/// A connection to a shim. Dropping it (or `detach`) lets go of the shim without stopping Claude Code.
pub struct Shim {
    pub socket: PathBuf,
    pub hello: Hello,
    commands: mpsc::UnboundedSender<Vec<u8>>,
}

/// Where shim sockets live: `shims/` in the daemon's home, or a per-user directory in /tmp when that path is too long
/// for a socket. Created private; one someone else made (the /tmp path is predictable) is refused.
pub fn socket_dir(home: &Path) -> anyhow::Result<PathBuf> {
    let preferred = home.join("shims");
    let dir = if preferred.as_os_str().len() + 18 <= MAX_SOCKET_PATH {
        preferred
    } else {
        PathBuf::from(format!("/tmp/cotta-shims-{}", unsafe { libc::getuid() }))
    };
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
    let meta = std::fs::symlink_metadata(&dir)?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::getuid() } || meta.permissions().mode() & 0o077 != 0 {
        bail!(
            "Refusing to use {} for shims: it must be a directory of this user's with mode 0700.",
            dir.display()
        );
    }
    Ok(dir)
}

fn new_socket_path(dir: &Path) -> PathBuf {
    dir.join(format!("{:012x}.sock", rand::random::<u64>() >> 16))
}

/// Starts a shim at `socket` (`mode` is its mode and options, as `["terminal", "--cols", "80"]`) running
/// `launch.command`, and connects to it. Its start-up errors go to `<socket>.err`, left for the caller to remove.
pub async fn spawn(launch: &Launch, socket: &Path, mode: &[String]) -> anyhow::Result<UnixStream> {
    let errors = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(with_suffix(socket, ".err"))?;
    std::fs::set_permissions(with_suffix(socket, ".err"), std::fs::Permissions::from_mode(0o600))?;
    let argv: Vec<String> = systemd_scope().iter().chain(&launch.shim).cloned().collect();
    let (program, prefix) = argv.split_first().context("no shim program")?;
    let mut command = tokio::process::Command::new(program);
    command
        .args(prefix)
        .args(mode)
        .arg("--socket")
        .arg(socket)
        .arg("--cwd")
        .arg(&launch.cwd)
        .arg("--")
        .arg(&launch.command)
        .args(&launch.args)
        .env_clear()
        .envs(launch.env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(errors);
    // systemd-run reaches the user's manager over the session bus: what it needs, as this process found it.
    if !systemd_scope().is_empty() {
        for name in ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] {
            if let Some(value) = std::env::var_os(name)
                && !launch.env.iter().any(|(k, _)| k == name)
            {
                command.env(name, value);
            }
        }
    }
    // The shim calls setsid() itself; it is only reaped here, never stopped with this process.
    let mut child = command.spawn().with_context(|| format!("Unable to run the shim ({program})"))?;
    let started = Instant::now();
    let stream = loop {
        match UnixStream::connect(socket).await {
            Ok(stream) => break stream,
            Err(error) if started.elapsed() < CONNECT_TIMEOUT => {
                if let Ok(Some(status)) = child.try_wait() {
                    let reason = std::fs::read_to_string(with_suffix(socket, ".err")).unwrap_or_default();
                    remove_leftovers(socket);
                    bail!("The shim exited before it accepted a connection ({status}): {}", reason.trim());
                }
                let _ = error;
                tokio::time::sleep(CONNECT_RETRY).await;
            }
            Err(error) => {
                let _ = child.start_kill();
                bail!("Unable to reach the shim at {}: {error}", socket.display());
            }
        }
    };
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(stream)
}

pub fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Removes what a shim leaves beside its socket (its log and start-up errors).
pub fn remove_leftovers(socket: &Path) {
    for suffix in [".log", ".err"] {
        let _ = std::fs::remove_file(with_suffix(socket, suffix));
    }
}

/// What the shim is started under. A daemon run by systemd (Linux, `INVOCATION_ID` set) lives in its service's
/// cgroup, which `systemctl stop` kills whole, setsid() or not: the shim goes into a scope of its own
/// (`systemd-run --user --scope`), so Claude Code outlives the service. Nothing elsewhere, or when the user's systemd
/// cannot make one.
fn systemd_scope() -> &'static [String] {
    static SCOPE: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    SCOPE.get_or_init(|| {
        if !cfg!(target_os = "linux") || std::env::var_os("INVOCATION_ID").is_none() {
            return Vec::new();
        }
        let works = std::process::Command::new("systemd-run")
            .args(["--user", "--scope", "--quiet", "true"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !works {
            eprintln!("systemd-run --user --scope does not work here: Claude Code stops with the service.");
            return Vec::new();
        }
        ["systemd-run", "--user", "--scope", "--quiet"].map(String::from).into()
    })
}

impl Shim {
    /// Starts Claude Code under a new shim and connects to it.
    pub async fn start(launch: &Launch) -> anyhow::Result<(Shim, mpsc::UnboundedReceiver<Event>)> {
        let socket = new_socket_path(&launch.socket_dir);
        let stream = spawn(launch, &socket, &["claude".into()]).await?;
        let connected = Shim::handshake(socket.clone(), stream, 0).await?;
        let _ = std::fs::remove_file(with_suffix(&socket, ".err"));
        Ok(connected)
    }

    /// Takes over a shim a previous daemon started, resuming after the last line it acknowledged.
    pub async fn attach(socket: &Path, resume_after: u64) -> anyhow::Result<(Shim, mpsc::UnboundedReceiver<Event>)> {
        let stream = match UnixStream::connect(socket).await {
            Ok(stream) => stream,
            Err(error) => {
                // Nothing listens: the shim was killed and left its socket, which nobody else removes.
                if error.kind() == std::io::ErrorKind::ConnectionRefused {
                    let _ = std::fs::remove_file(socket);
                    let _ = std::fs::remove_file(with_suffix(socket, ".spool"));
                    remove_leftovers(socket);
                }
                bail!("Unable to reach the shim at {}: {error}", socket.display());
            }
        };
        Shim::handshake(socket.to_owned(), stream, resume_after).await
    }

    async fn handshake(socket: PathBuf, stream: UnixStream, resume_after: u64) -> anyhow::Result<(Shim, mpsc::UnboundedReceiver<Event>)> {
        let (read, mut write) = stream.into_split();
        let mut reader = BufReader::new(read);
        let (events_tx, events) = mpsc::unbounded_channel();
        // The greeting, after any replayed stderr.
        let hello = loop {
            let mut line = Vec::new();
            let read = tokio::time::timeout(CONNECT_TIMEOUT, reader.read_until(b'\n', &mut line)).await;
            let Ok(Ok(n)) = read else {
                bail!("The shim at {} did not greet", socket.display())
            };
            if n == 0 {
                bail!("The shim at {} closed the connection before greeting", socket.display());
            }
            strip_newline(&mut line);
            match line.first() {
                Some(b'H') => break serde_json::from_slice::<Hello>(line.get(2..).unwrap_or_default())?,
                Some(b'S') => {
                    let _ = events_tx.send(Event::Stderr(line.get(2..).unwrap_or_default().to_vec()));
                }
                _ => bail!("The shim at {} sent something other than a greeting", socket.display()),
            }
        };
        if hello.shim != "cotta-shim" || hello.mode != "claude" {
            bail!("What listens at {} is not a Claude Code shim; leaving it alone.", socket.display());
        }
        if !(PROTOCOL_MIN..=PROTOCOL).contains(&hello.protocol) {
            bail!(
                "The shim at {} speaks protocol {}; this daemon speaks {PROTOCOL_MIN}–{PROTOCOL}. Leaving it alone.",
                socket.display(),
                hello.protocol
            );
        }
        write.write_all(format!("R {resume_after}\n").as_bytes()).await?;
        let (commands, mut outgoing) = mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(bytes) = outgoing.recv().await {
                // Nothing to write: let go (see `detach`).
                if bytes.is_empty() || write.write_all(&bytes).await.is_err() {
                    break;
                }
            }
            let _ = write.shutdown().await;
        });
        let log_socket = socket.clone();
        tokio::spawn(async move {
            let mut last = resume_after;
            loop {
                let mut line = Vec::new();
                match reader.read_until(b'\n', &mut line).await {
                    Ok(0) | Err(_) => {
                        let _ = events_tx.send(Event::Lost("the connection closed".into()));
                        return;
                    }
                    Ok(_) => {}
                }
                if line.len() > MAX_LINE_BYTES {
                    let _ = events_tx.send(Event::Lost("a line was over the size limit".into()));
                    return;
                }
                strip_newline(&mut line);
                let body = line.get(2..).unwrap_or_default();
                match line.first() {
                    Some(b'O') => {
                        let (number, rest) = match body.iter().position(|b| *b == b' ') {
                            Some(space) => (&body[..space], &body[space + 1..]),
                            None => (body, &[][..]),
                        };
                        let Some(seq) = std::str::from_utf8(number).ok().and_then(|n| n.parse::<u64>().ok()) else {
                            continue;
                        };
                        if seq <= last {
                            continue;
                        }
                        last = seq;
                        if events_tx.send(Event::Stdout { seq, line: rest.to_vec() }).is_err() {
                            return;
                        }
                    }
                    Some(b'S') => {
                        let _ = events_tx.send(Event::Stderr(body.to_vec()));
                    }
                    Some(b'X') => {
                        let exit = serde_json::from_slice(body).unwrap_or(Exit { code: None, signal: None });
                        remove_leftovers(&log_socket);
                        let _ = events_tx.send(Event::Exited(exit));
                        return;
                    }
                    _ => {}
                }
            }
        });
        Ok((Shim { socket, hello, commands }, events))
    }

    fn send(&self, line: Vec<u8>) -> bool {
        self.commands.send(line).is_ok()
    }

    /// Writes one line to Claude Code's stdin (`line` holds no newline).
    pub fn input(&self, line: &str) -> bool {
        let mut framed = Vec::with_capacity(line.len() + 3);
        framed.extend_from_slice(b"I ");
        framed.extend_from_slice(line.as_bytes());
        framed.push(b'\n');
        self.send(framed)
    }

    /// Closes Claude Code's stdin: it exits once done.
    pub fn close_input(&self) -> bool {
        self.send(b"E\n".to_vec())
    }

    /// Lets go of the shim: the connection closes once what was sent before is written, and Claude Code runs on, for
    /// a later daemon to take over.
    pub fn detach(&self) -> bool {
        self.send(Vec::new())
    }

    /// Everything up to `seq` is handled: the shim drops it.
    pub fn acknowledge(&self, seq: u64) -> bool {
        self.send(format!("A {seq}\n").into_bytes())
    }

    /// Signals Claude Code's process group.
    pub fn signal(&self, signal: Signal) -> bool {
        let name = match signal {
            Signal::Term => "TERM",
            Signal::Int => "INT",
            Signal::Kill => "KILL",
        };
        self.send(format!("K {name}\n").into_bytes())
    }

    /// Whether this shim is not the one the daemon would start now (an older protocol or build): retired once idle.
    pub fn outdated(&self) -> bool {
        self.hello.protocol < PROTOCOL || self.hello.version.as_deref() != Some(cotta_shim::VERSION)
    }
}

fn strip_newline(line: &mut Vec<u8>) {
    if line.last() == Some(&b'\n') {
        line.pop();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The shim is this crate's own `cotta shim`; in unit tests, the workspace's standalone build of the same code.
    pub(crate) fn shim_program() -> Vec<String> {
        let target = std::env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../target"));
        let standalone = target.join("debug/cotta-shim");
        if !standalone.exists() {
            let status = std::process::Command::new(env!("CARGO"))
                .args(["build", "-q", "-p", "cotta-shim", "--bin", "cotta-shim"])
                .status()
                .unwrap();
            assert!(status.success());
        }
        vec![standalone.to_string_lossy().into_owned()]
    }

    fn launch(dir: &Path, command: &str, args: &[&str]) -> Launch {
        Launch {
            shim: shim_program(),
            socket_dir: socket_dir(dir).unwrap(),
            cwd: dir.to_owned(),
            env: vec![("PATH".into(), std::env::var("PATH").unwrap())],
            command: command.into(),
            args: args.iter().map(|a| a.to_string()).collect(),
        }
    }

    async fn next(events: &mut mpsc::UnboundedReceiver<Event>) -> Event {
        tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("an event")
            .expect("open")
    }

    fn scratch() -> PathBuf {
        // Short: the socket path must fit.
        let dir = PathBuf::from(format!("/tmp/cs-{:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn echoes_through_the_shim_and_replays_what_was_not_acknowledged() {
        let dir = scratch();
        let (shim, mut events) = Shim::start(&launch(&dir, "cat", &[])).await.unwrap();
        assert_eq!(shim.hello.protocol, PROTOCOL);
        assert!(shim.hello.pid.is_some());
        assert!(!shim.outdated());
        shim.input("one");
        shim.input("two");
        assert_eq!(
            next(&mut events).await,
            Event::Stdout {
                seq: 1,
                line: b"one".to_vec()
            }
        );
        assert_eq!(
            next(&mut events).await,
            Event::Stdout {
                seq: 2,
                line: b"two".to_vec()
            }
        );
        shim.acknowledge(1);
        // Let go (a daemon restarting), then take it over: line 2 comes again.
        let socket = shim.socket.clone();
        drop(shim);
        drop(events);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (shim, mut events) = Shim::attach(&socket, 1).await.unwrap();
        assert_eq!(
            next(&mut events).await,
            Event::Stdout {
                seq: 2,
                line: b"two".to_vec()
            }
        );
        shim.acknowledge(2);
        shim.close_input();
        assert_eq!(
            next(&mut events).await,
            Event::Exited(Exit {
                code: Some(0),
                signal: None
            })
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_signal_ends_claude_code_and_a_failed_start_says_why() {
        let dir = scratch();
        let (shim, mut events) = Shim::start(&launch(&dir, "sleep", &["30"])).await.unwrap();
        shim.signal(Signal::Term);
        let Event::Exited(exit) = next(&mut events).await else { panic!() };
        assert_eq!(exit.signal, Some(serde_json::json!("SIGTERM")));

        let mut broken = launch(&dir, "cat", &[]);
        broken.shim.push("--no-such-option".into());
        assert!(Shim::start(&broken).await.is_err());
        assert!(Shim::attach(&dir.join("none.sock"), 0).await.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
