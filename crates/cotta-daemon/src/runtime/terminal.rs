//! Terminals: the user's login shell in a pty, held by a shim in terminal mode (crates/cotta-shim/PROTOCOL.md,
//! "Terminal mode"), so it outlives the daemon. Each shim's socket is `t-<id>.sock` in the shims' directory, with a
//! note beside it (`.json`: the terminal's id, directory and start), which is all a later daemon needs to take the
//! terminals over. A terminal is gone once its socket is: the shim removes it when the shell has exited.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, bail};
use cotta_protocol::terminals::TerminalInfo;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};

use super::shim::{self, Hello, Launch};

pub const MAX_TERMINALS: usize = 32;
const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
/// The largest frame the shim sends (it sends output in reads of 16 KiB).
const MAX_FRAME: usize = 4 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum TerminalError {
    InvalidCwd,
    TooMany,
    NotFound,
    Unavailable(String),
}

impl TerminalError {
    pub fn code(&self) -> &'static str {
        match self {
            TerminalError::InvalidCwd => "invalid_cwd",
            TerminalError::TooMany => "too_many_terminals",
            TerminalError::NotFound => "terminal_not_found",
            TerminalError::Unavailable(_) => "terminal_unavailable",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Note {
    id: String,
    cwd: String,
    created_at_ms: u64,
}

struct Terminal {
    note: Note,
    socket: PathBuf,
    /// The attachment that has it now (0: none): a newer one replaces it.
    attached: AtomicU64,
}

pub struct Terminals {
    /// `[<cotta>, "shim"]`.
    shim: Vec<String>,
    socket_dir: PathBuf,
    /// A fresh login's environment, which the shell starts from.
    env: Vec<(String, String)>,
    /// The user's login shell (`env::user_shell`), started as a login shell.
    shell: String,
    terminals: Mutex<HashMap<String, std::sync::Arc<Terminal>>>,
    attachments: AtomicU64,
}

/// One kind of frame from the shim.
#[derive(Debug, PartialEq)]
pub enum Output {
    Bytes(Vec<u8>),
    Exited(shim::Exit),
}

/// A connection to a terminal's shim: the reader gets its recent output, then live output.
pub struct Attachment {
    pub hello: Hello,
    pub reader: OutputReader,
    pub writer: InputWriter,
    token: u64,
    terminal: std::sync::Arc<Terminal>,
}

impl Attachment {
    /// Whether no newer attachment has replaced this one.
    pub fn current(&self) -> bool {
        self.terminal.attached.load(Ordering::SeqCst) == self.token
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        let _ = self
            .terminal
            .attached
            .compare_exchange(self.token, 0, Ordering::SeqCst, Ordering::SeqCst);
    }
}

pub struct OutputReader(BufReader<OwnedReadHalf>);

impl OutputReader {
    /// The next output, or the shell's exit; None when the shim let this connection go (another client took it, or
    /// the shim ended).
    pub async fn next(&mut self) -> anyhow::Result<Option<Output>> {
        let mut head = [0u8; 5];
        match self.0.read_exact(&mut head).await {
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(error) => return Err(error.into()),
        }
        let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if length > MAX_FRAME {
            bail!("a {length}-byte frame from the shim");
        }
        let mut payload = vec![0u8; length];
        self.0.read_exact(&mut payload).await?;
        match head[0] {
            b'O' => Ok(Some(Output::Bytes(payload))),
            b'X' => Ok(Some(Output::Exited(serde_json::from_slice(&payload)?))),
            kind => bail!("an unknown frame ({kind}) from the shim"),
        }
    }
}

pub struct InputWriter(OwnedWriteHalf);

impl InputWriter {
    async fn frame(&mut self, kind: u8, payload: &[u8]) -> std::io::Result<()> {
        let mut frame = Vec::with_capacity(payload.len() + 5);
        frame.push(kind);
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload);
        self.0.write_all(&frame).await
    }

    pub async fn input(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        self.frame(b'I', bytes).await
    }

    pub async fn resize(&mut self, cols: u16, rows: u16) -> std::io::Result<()> {
        let mut size = cols.to_be_bytes().to_vec();
        size.extend_from_slice(&rows.to_be_bytes());
        self.frame(b'W', &size).await
    }

    /// Hangs the shell up, as closing a terminal window does.
    pub async fn hang_up(&mut self) -> std::io::Result<()> {
        self.frame(b'C', &[]).await
    }
}

/// Connects to a terminal shim and reads its hello.
async fn connect(socket: &Path) -> anyhow::Result<(Hello, BufReader<OwnedReadHalf>, OwnedWriteHalf)> {
    let stream = UnixStream::connect(socket).await?;
    let (read, write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    reader.read_line(&mut line).await?;
    let hello: Hello = serde_json::from_str(line.trim_end().strip_prefix("H ").context("no hello from the shim")?)?;
    if hello.shim != "cotta-shim" || hello.mode != "terminal" {
        bail!("{} is not a terminal shim", socket.display());
    }
    Ok((hello, reader, write))
}

fn note_path(socket: &Path) -> PathBuf {
    shim::with_suffix(socket, ".json")
}

fn is_terminal_socket(name: &str) -> bool {
    name.strip_prefix("t-")
        .and_then(|n| n.strip_suffix(".sock"))
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

impl Terminals {
    pub fn new(shim: Vec<String>, socket_dir: PathBuf, env: Vec<(String, String)>, shell: String) -> Terminals {
        Terminals {
            shim,
            socket_dir,
            env,
            shell,
            terminals: Mutex::default(),
            attachments: AtomicU64::new(1),
        }
    }

    /// Takes over the terminals a previous daemon left running (their sockets and notes). One whose shim is gone is
    /// cleared away. The number taken over.
    pub async fn recover(&self) -> usize {
        let Ok(entries) = std::fs::read_dir(&self.socket_dir) else {
            return 0;
        };
        let mut recovered = 0;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_terminal_socket(&name) {
                continue;
            }
            let socket = entry.path();
            let note = std::fs::read(note_path(&socket))
                .ok()
                .and_then(|b| serde_json::from_slice::<Note>(&b).ok());
            match (note, UnixStream::connect(&socket).await) {
                (Some(note), Ok(_)) => {
                    self.terminals.lock().unwrap().insert(
                        note.id.clone(),
                        std::sync::Arc::new(Terminal {
                            note,
                            socket,
                            attached: AtomicU64::new(0),
                        }),
                    );
                    recovered += 1;
                }
                (_, Err(_)) => {
                    let _ = std::fs::remove_file(&socket);
                    let _ = std::fs::remove_file(note_path(&socket));
                    shim::remove_leftovers(&socket);
                }
                // A terminal without its note can't be named: it is hung up rather than left unseen.
                (None, Ok(_)) => {
                    if let Ok((_, _, write)) = connect(&socket).await {
                        let _ = InputWriter(write).hang_up().await;
                    }
                }
            }
        }
        recovered
    }

    /// Forgets the terminals whose shell has exited (their shim removed its socket).
    fn prune(&self) {
        self.terminals.lock().unwrap().retain(|_, t| {
            let alive = t.socket.exists();
            if !alive {
                let _ = std::fs::remove_file(note_path(&t.socket));
                shim::remove_leftovers(&t.socket);
            }
            alive
        });
    }

    fn info(terminal: &Terminal) -> TerminalInfo {
        TerminalInfo {
            terminal_id: terminal.note.id.clone(),
            cwd: terminal.note.cwd.clone(),
            created_at_ms: terminal.note.created_at_ms,
            attached: terminal.attached.load(Ordering::SeqCst) != 0,
        }
    }

    /// The terminals, oldest first.
    pub fn list(&self) -> Vec<TerminalInfo> {
        self.prune();
        let mut list: Vec<TerminalInfo> = self.terminals.lock().unwrap().values().map(|t| Self::info(t)).collect();
        list.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.terminal_id.cmp(&b.terminal_id))
        });
        list
    }

    /// Starts the user's login shell in `cwd` (home when none).
    pub async fn create(&self, cwd: Option<&str>, cols: Option<u16>, rows: Option<u16>) -> Result<TerminalInfo, TerminalError> {
        self.prune();
        if self.terminals.lock().unwrap().len() >= MAX_TERMINALS {
            return Err(TerminalError::TooMany);
        }
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
        let cwd = PathBuf::from(cwd.unwrap_or(&home));
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(TerminalError::InvalidCwd);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let socket = self.socket_dir.join(format!("t-{}.sock", &id[..8]));
        let mut env = self.env.clone();
        env.retain(|(k, _)| k != "TERM" && k != "COLORTERM");
        env.extend([("TERM".into(), "xterm-256color".into()), ("COLORTERM".into(), "truecolor".into())]);
        let launch = Launch {
            shim: self.shim.clone(),
            socket_dir: self.socket_dir.clone(),
            cwd: cwd.clone(),
            env,
            command: self.shell.clone(),
            args: vec!["-l".into()],
        };
        let (cols, rows) = (cols.unwrap_or(DEFAULT_COLS).max(1), rows.unwrap_or(DEFAULT_ROWS).max(1));
        let mode = ["terminal", "--cols", &cols.to_string(), "--rows", &rows.to_string()].map(String::from);
        let started = shim::spawn(&launch, &socket, &mode)
            .await
            .map_err(|e| TerminalError::Unavailable(format!("{e:#}")))?;
        // The spawn's own connection only proved the shim up: dropped, the ring stays for the app.
        drop(started);
        let _ = std::fs::remove_file(shim::with_suffix(&socket, ".err"));
        let note = Note {
            id: id.clone(),
            cwd: cwd.to_string_lossy().into_owned(),
            created_at_ms: crate::auth::now_ms(),
        };
        let written = serde_json::to_vec(&note)
            .map_err(std::io::Error::other)
            .and_then(|bytes| crate::home::write_atomic(&note_path(&socket), &bytes, 0o600));
        if let Err(failure) = written {
            eprintln!("Terminal {id}: keeping its note: {failure}");
        }
        let terminal = std::sync::Arc::new(Terminal {
            note,
            socket,
            attached: AtomicU64::new(0),
        });
        let info = Self::info(&terminal);
        self.terminals.lock().unwrap().insert(id, terminal);
        Ok(info)
    }

    fn get(&self, id: &str) -> Result<std::sync::Arc<Terminal>, TerminalError> {
        self.prune();
        self.terminals.lock().unwrap().get(id).cloned().ok_or(TerminalError::NotFound)
    }

    /// Connects to a terminal: its recent output, then live output. A connection it had before is let go.
    pub async fn attach(&self, id: &str) -> Result<Attachment, TerminalError> {
        let terminal = self.get(id)?;
        let (hello, reader, writer) = connect(&terminal.socket).await.map_err(|_| TerminalError::NotFound)?;
        let token = self.attachments.fetch_add(1, Ordering::SeqCst);
        terminal.attached.store(token, Ordering::SeqCst);
        Ok(Attachment {
            hello,
            reader: OutputReader(reader),
            writer: InputWriter(writer),
            token,
            terminal,
        })
    }

    /// Hangs a terminal's shell up; its shim ends once the shell has.
    pub async fn close(&self, id: &str) -> Result<(), TerminalError> {
        let terminal = self.get(id)?;
        let (_, _, write) = connect(&terminal.socket).await.map_err(|_| TerminalError::NotFound)?;
        InputWriter(write)
            .hang_up()
            .await
            .map_err(|e| TerminalError::Unavailable(e.to_string()))?;
        self.terminals.lock().unwrap().remove(id);
        let _ = std::fs::remove_file(note_path(&terminal.socket));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn terminals(dir: &Path) -> Terminals {
        let env = vec![
            ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
            ("HOME".into(), std::env::var("HOME").unwrap_or_default()),
        ];
        // Not the user's own shell and its profile.
        Terminals::new(crate::runtime::shim::tests::shim_program(), dir.to_owned(), env, "/bin/sh".into())
    }

    /// Reads output until `wanted` shows (or a few seconds pass).
    async fn read_until(reader: &mut OutputReader, wanted: &str) -> String {
        let mut seen = String::new();
        let _ = tokio::time::timeout(Duration::from_secs(10), async {
            while let Ok(Some(Output::Bytes(bytes))) = reader.next().await {
                seen.push_str(&String::from_utf8_lossy(&bytes));
                if seen.contains(wanted) {
                    break;
                }
            }
        })
        .await;
        seen
    }

    #[tokio::test]
    async fn a_shell_runs_outlives_its_manager_and_closes() {
        let dir = PathBuf::from(format!("/tmp/ct-{:08x}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = terminals(&dir);
        assert_eq!(first.create(Some("relative"), None, None).await, Err(TerminalError::InvalidCwd));
        let info = first.create(Some("/tmp"), Some(100), Some(30)).await.unwrap();
        let mut attached = first.attach(&info.terminal_id).await.unwrap();
        assert!(first.list()[0].attached);
        attached.writer.input(b"echo cotta-$((40 + 2))\n").await.unwrap();
        let seen = read_until(&mut attached.reader, "cotta-42").await;
        assert!(seen.contains("cotta-42"), "{seen:?}");
        drop(attached);
        assert!(!first.list()[0].attached);

        // A later daemon finds it, and its recent output.
        let second = terminals(&dir);
        assert_eq!(second.recover().await, 1);
        assert_eq!(second.list()[0].terminal_id, info.terminal_id);
        let mut again = second.attach(&info.terminal_id).await.unwrap();
        assert!(read_until(&mut again.reader, "cotta-42").await.contains("cotta-42"));
        // Another attachment takes it over: this one ends.
        let _third = second.attach(&info.terminal_id).await.unwrap();
        assert!(!again.current());
        let ended = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match again.reader.next().await {
                    Ok(Some(Output::Bytes(_))) => continue,
                    other => break other,
                }
            }
        })
        .await;
        assert!(matches!(ended, Ok(Ok(None)) | Ok(Err(_))), "{ended:?}");

        second.close(&info.terminal_id).await.unwrap();
        assert!(second.list().is_empty());
        assert_eq!(second.attach(&info.terminal_id).await.err(), Some(TerminalError::NotFound));
        let _ = std::fs::remove_dir_all(dir);
    }
}
