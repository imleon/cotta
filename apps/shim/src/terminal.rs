//! Terminal mode: the shim holds a pty and the shell in it, so the shell (and what runs in it) outlives daemon
//! restarts. Output is a byte stream: the shim keeps the most recent bytes in a ring and replays them to every client
//! that connects, then streams live output; nothing is acknowledged. Framing is in PROTOCOL.md ("Terminal mode").

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::{Log, PROTOCOL, STOP_REQUESTED, VERSION, WRITE_TIMEOUT, bind_private, request_stop, with_suffix};

const USAGE: &str =
    "usage: cotta-shim terminal --socket <path> [--cwd <dir>] [--cols N] [--rows N] [--replay-bytes N] -- <command> [args...]";
const READ_CHUNK: usize = 16 * 1024;
/// After a hang-up, how long the shell's process group has before SIGKILL (as the daemon's terminals had).
const HANGUP_GRACE: Duration = Duration::from_secs(2);
const WRITE_CHUNK: usize = 64 * 1024;
/// The largest frame a client may send (input or a control frame).
const MAX_CLIENT_FRAME: usize = 1024 * 1024;

struct Options {
    socket: PathBuf,
    cwd: Option<PathBuf>,
    cols: u16,
    rows: u16,
    replay_bytes: usize,
    command: Vec<String>,
}

fn parse_options(args: &[String]) -> Result<Options, String> {
    let mut options = Options {
        socket: PathBuf::new(),
        cwd: None,
        cols: 80,
        rows: 24,
        replay_bytes: 256 * 1024,
        command: Vec::new(),
    };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().cloned().ok_or_else(|| format!("{name} needs a value"));
        let number = |name: &str, text: String| text.parse::<u64>().map_err(|_| format!("{name} takes a number"));
        match arg.as_str() {
            "--socket" => options.socket = PathBuf::from(value("--socket")?),
            "--cwd" => options.cwd = Some(PathBuf::from(value("--cwd")?)),
            "--cols" => options.cols = dimension("--cols", number("--cols", value("--cols")?)?)?,
            "--rows" => options.rows = dimension("--rows", number("--rows", value("--rows")?)?)?,
            "--replay-bytes" => options.replay_bytes = number("--replay-bytes", value("--replay-bytes")?)?.max(1) as usize,
            "--" => {
                options.command = args.by_ref().cloned().collect();
                break;
            }
            other => return Err(format!("unknown option {other}\n{USAGE}")),
        }
    }
    if options.socket.as_os_str().is_empty() || options.command.is_empty() {
        return Err(USAGE.into());
    }
    Ok(options)
}

fn dimension(name: &str, value: u64) -> Result<u16, String> {
    u16::try_from(value)
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| format!("{name} takes a number from 1 to 65535"))
}

/// The most recent output, numbered by byte: `bytes` holds offsets `[total - bytes.len(), total)`.
struct Ring {
    bytes: VecDeque<u8>,
    capacity: usize,
    total: u64,
}

impl Ring {
    fn push(&mut self, data: &[u8]) {
        self.total += data.len() as u64;
        let data = &data[data.len().saturating_sub(self.capacity)..];
        let overflow = (self.bytes.len() + data.len()).saturating_sub(self.capacity);
        self.bytes.drain(..overflow);
        self.bytes.extend(data);
    }

    fn start(&self) -> u64 {
        self.total - self.bytes.len() as u64
    }

    /// Up to `max` bytes from offset `from` (moved up to the oldest kept byte when it has gone).
    fn read(&self, from: u64, max: usize) -> (u64, Vec<u8>) {
        let from = from.max(self.start());
        let skip = (from - self.start()) as usize;
        let take = (self.bytes.len() - skip).min(max);
        (from, self.bytes.range(skip..skip + take).copied().collect())
    }
}

struct State {
    ring: Ring,
    client: Option<(u64, UnixStream)>,
    cols: u16,
    rows: u16,
    /// The exit as JSON, once the shell has exited.
    exit: Option<String>,
    exit_delivered: bool,
    /// When a hang-up was asked for (`C`, or the shim told to stop): the shell's group is killed after the grace.
    hung_up_at: Option<Instant>,
}

struct Terminal {
    state: Mutex<State>,
    changed: Condvar,
    master: File,
    shell_pid: u32,
    log: Log,
    next_client: AtomicU64,
}

pub fn main(args: &[String]) -> ExitCode {
    let options = match parse_options(args) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match run(options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("cotta-shim: {error}");
            ExitCode::FAILURE
        }
    }
}

/// A pty pair at the given size: (master, slave). The master is not inherited by children.
fn open_pty(cols: u16, rows: u16) -> io::Result<(OwnedFd, OwnedFd)> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let result = unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), &raw mut size) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    Ok((master, slave))
}

fn set_size(master: &File, cols: u16, rows: u16) {
    let size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // The kernel sends SIGWINCH to the terminal's foreground process group.
    unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ as _, &size) };
}

fn spawn_shell(options: &Options, slave: &OwnedFd) -> io::Result<Child> {
    let mut command = Command::new(&options.command[0]);
    command
        .args(&options.command[1..])
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave.try_clone()?));
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    unsafe {
        command.pre_exec(|| {
            // Its own session with the pty as its controlling terminal, as a terminal app starts a shell. The shim's
            // signal dispositions are not the shell's.
            libc::signal(libc::SIGHUP, libc::SIG_DFL);
            libc::signal(libc::SIGTERM, libc::SIG_DFL);
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command.spawn()
}

fn run(options: Options) -> io::Result<()> {
    // Its own session, so stopping the daemon's service leaves it be (as in Claude mode).
    unsafe {
        libc::setsid();
        libc::signal(libc::SIGTERM, request_stop as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, request_stop as *const () as libc::sighandler_t);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        // A client that goes away mid-write must not end the shim.
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let socket_dir = options
        .socket
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
        .to_path_buf();
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&socket_dir)?;
    let log = Log::open(&with_suffix(&options.socket, ".log"));
    let listener = bind_private(&options.socket)?;

    let (master, slave) = open_pty(options.cols, options.rows)?;
    let child = match spawn_shell(&options, &slave) {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(&options.socket);
            return Err(io::Error::new(
                error.kind(),
                format!("could not start {}: {error}", options.command[0]),
            ));
        }
    };
    // Only the shell holds the slave now: once it (and whatever it left holding the terminal) is gone, reads end.
    drop(slave);
    log.line(&format!(
        "cotta-shim {VERSION} protocol {PROTOCOL} started terminal pid {} in {} ({}x{})",
        child.id(),
        options.cwd.as_deref().unwrap_or(Path::new(".")).display(),
        options.cols,
        options.rows
    ));

    let terminal = Arc::new(Terminal {
        state: Mutex::new(State {
            ring: Ring {
                bytes: VecDeque::new(),
                capacity: options.replay_bytes,
                total: 0,
            },
            client: None,
            cols: options.cols,
            rows: options.rows,
            exit: None,
            exit_delivered: false,
            hung_up_at: None,
        }),
        changed: Condvar::new(),
        master: File::from(master),
        shell_pid: child.id(),
        log,
        next_client: AtomicU64::new(1),
    });

    {
        let terminal = terminal.clone();
        thread::spawn(move || pump_output(&terminal));
    }
    {
        let terminal = terminal.clone();
        thread::spawn(move || wait_shell(&terminal, child));
    }
    {
        let terminal = terminal.clone();
        thread::spawn(move || accept_clients(&terminal, listener));
    }

    supervise(&terminal);
    let _ = std::fs::remove_file(&options.socket);
    terminal.log.line("exiting");
    Ok(())
}

/// Reads the shell's output into the ring for as long as the pty gives any. Never waits on a client.
fn pump_output(terminal: &Terminal) {
    let mut buffer = vec![0u8; READ_CHUNK];
    let mut master = &terminal.master;
    loop {
        match master.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                let mut state = terminal.state.lock().unwrap();
                state.ring.push(&buffer[..read]);
                terminal.changed.notify_all();
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            // EIO: every holder of the terminal's other end has closed it.
            Err(_) => break,
        }
    }
}

fn exit_json(status: io::Result<std::process::ExitStatus>) -> String {
    match status {
        Ok(status) => match (status.code(), status.signal()) {
            (Some(code), _) => format!("{{\"code\":{code}}}"),
            (None, Some(signal)) => format!("{{\"signal\":\"{}\"}}", crate::signal_name(signal)),
            _ => "{\"code\":null}".into(),
        },
        Err(_) => "{\"code\":null}".into(),
    }
}

fn wait_shell(terminal: &Terminal, mut child: Child) {
    let exit = exit_json(child.wait());
    // What the shell wrote just before it exited may still be on its way through the pty.
    thread::sleep(Duration::from_millis(50));
    let mut state = terminal.state.lock().unwrap();
    terminal.log.line(&format!("shell exited {exit}"));
    state.exit = Some(exit);
    terminal.changed.notify_all();
}

fn hello(terminal: &Terminal, state: &State) -> String {
    format!(
        "H {{\"shim\":\"cotta-shim\",\"protocol\":{PROTOCOL},\"mode\":\"terminal\",\"version\":\"{VERSION}\",\"pid\":{},\"child_exited\":{},\"cols\":{},\"rows\":{}}}\n",
        terminal.shell_pid,
        state.exit.as_deref().unwrap_or("null"),
        state.cols,
        state.rows
    )
}

fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 5);
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn is_current(state: &State, id: u64) -> bool {
    state.client.as_ref().is_some_and(|(current, _)| *current == id)
}

fn drop_client(terminal: &Terminal, state: &mut State, id: u64, reason: &str) {
    if is_current(state, id)
        && let Some((_, stream)) = state.client.take()
    {
        let _ = stream.shutdown(std::net::Shutdown::Both);
        terminal.log.line(&format!("client {id} disconnected ({reason})"));
        terminal.changed.notify_all();
    }
}

fn accept_clients(terminal: &Arc<Terminal>, listener: UnixListener) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let terminal = terminal.clone();
        thread::spawn(move || serve_client(&terminal, stream));
    }
}

/// Greets the client, makes it the current one (closing the previous), then reads its frames; a writer thread sends
/// it the ring from its oldest byte, then live output, then the exit.
fn serve_client(terminal: &Arc<Terminal>, stream: UnixStream) {
    let id = terminal.next_client.fetch_add(1, Ordering::SeqCst);
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let (Ok(mut writer), Ok(control)) = (stream.try_clone(), stream.try_clone()) else {
        return;
    };
    let start = {
        let mut state = terminal.state.lock().unwrap();
        if writer.write_all(hello(terminal, &state).as_bytes()).is_err() {
            return;
        }
        if let Some((previous, previous_stream)) = state.client.take() {
            let _ = previous_stream.shutdown(std::net::Shutdown::Both);
            terminal.log.line(&format!("client {previous} replaced"));
        }
        state.client = Some((id, control));
        terminal.log.line(&format!("client {id} connected"));
        terminal.changed.notify_all();
        state.ring.start()
    };
    {
        let terminal = terminal.clone();
        thread::spawn(move || write_client(&terminal, id, writer, start));
    }
    let mut reader = stream;
    while let Some((kind, payload)) = read_frame(&mut reader) {
        if !handle_frame(terminal, id, kind, &payload) {
            break;
        }
    }
    let mut state = terminal.state.lock().unwrap();
    drop_client(terminal, &mut state, id, "closed");
}

fn read_frame(reader: &mut impl Read) -> Option<(u8, Vec<u8>)> {
    let mut header = [0u8; 5];
    reader.read_exact(&mut header).ok()?;
    let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if length > MAX_CLIENT_FRAME {
        return None;
    }
    let mut payload = vec![0u8; length];
    reader.read_exact(&mut payload).ok()?;
    Some((header[0], payload))
}

fn write_client(terminal: &Terminal, id: u64, mut stream: UnixStream, mut cursor: u64) {
    loop {
        let mut out = Vec::new();
        let mut exit_sent = false;
        {
            let mut state = terminal.state.lock().unwrap();
            loop {
                if !is_current(&state, id) {
                    return;
                }
                if cursor < state.ring.total {
                    // A client that fell behind the ring skips to its oldest byte.
                    let (from, bytes) = state.ring.read(cursor, WRITE_CHUNK);
                    cursor = from + bytes.len() as u64;
                    out.extend_from_slice(&frame(b'O', &bytes));
                }
                if cursor >= state.ring.total
                    && let Some(exit) = &state.exit
                {
                    out.extend_from_slice(&frame(b'X', exit.as_bytes()));
                    exit_sent = true;
                }
                if !out.is_empty() {
                    break;
                }
                state = terminal.changed.wait(state).unwrap();
            }
        }
        if stream.write_all(&out).is_err() {
            let mut state = terminal.state.lock().unwrap();
            drop_client(terminal, &mut state, id, "write failed");
            return;
        }
        if exit_sent {
            let mut state = terminal.state.lock().unwrap();
            if is_current(&state, id) {
                state.exit_delivered = true;
                terminal.changed.notify_all();
            }
            return;
        }
    }
}

/// One client frame; false when the client is no longer the current one, or sent something it may not.
fn handle_frame(terminal: &Terminal, id: u64, kind: u8, payload: &[u8]) -> bool {
    let mut state = terminal.state.lock().unwrap();
    if !is_current(&state, id) {
        return false;
    }
    match kind {
        b'I' => {
            drop(state);
            let mut master = &terminal.master;
            if master.write_all(payload).is_err() {
                terminal.log.line("could not write to the terminal");
            }
        }
        b'W' if payload.len() == 4 => {
            let cols = u16::from_be_bytes([payload[0], payload[1]]);
            let rows = u16::from_be_bytes([payload[2], payload[3]]);
            if cols > 0 && rows > 0 && (cols, rows) != (state.cols, state.rows) {
                state.cols = cols;
                state.rows = rows;
                set_size(&terminal.master, cols, rows);
            }
        }
        b'C' if payload.is_empty() => {
            if state.hung_up_at.is_none() && state.exit.is_none() {
                terminal.log.line("hanging up the shell");
                state.hung_up_at = Some(Instant::now());
                signal(terminal.shell_pid, libc::SIGHUP);
                terminal.changed.notify_all();
            }
        }
        other => {
            terminal.log.line(&format!("ignored a client frame {:?}", other as char));
            drop_client(terminal, &mut state, id, "invalid frame");
            return false;
        }
    }
    true
}

fn signal(pid: u32, signal: libc::c_int) {
    unsafe { libc::kill(pid as libc::pid_t, signal) };
}

/// Waits until the shell has exited and its exit reached a client (or no client is connected to get it), hanging the
/// shell up when asked to and killing what is left of its process group after the grace.
fn supervise(terminal: &Terminal) {
    let mut killed = false;
    loop {
        let state = terminal.state.lock().unwrap();
        let (mut state, _) = terminal.changed.wait_timeout(state, Duration::from_millis(200)).unwrap();
        if state.exit.is_some() && (state.exit_delivered || state.client.is_none()) {
            return;
        }
        if STOP_REQUESTED.load(Ordering::SeqCst) && state.hung_up_at.is_none() && state.exit.is_none() {
            terminal.log.line("asked to stop; hanging up the shell");
            state.hung_up_at = Some(Instant::now());
            signal(terminal.shell_pid, libc::SIGHUP);
        }
        if !killed && state.exit.is_none() && state.hung_up_at.is_some_and(|at| at.elapsed() >= HANGUP_GRACE) {
            terminal.log.line("the shell did not hang up; killing its process group");
            // The shell leads its own session and process group.
            unsafe { libc::kill(-(terminal.shell_pid as libc::pid_t), libc::SIGKILL) };
            killed = true;
        }
        if STOP_REQUESTED.load(Ordering::SeqCst) && state.exit.is_some() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ring_keeps_the_most_recent_bytes() {
        let mut ring = Ring {
            bytes: VecDeque::new(),
            capacity: 4,
            total: 0,
        };
        ring.push(b"ab");
        ring.push(b"cdef");
        assert_eq!((ring.start(), ring.total), (2, 6));
        assert_eq!(ring.read(0, 10), (2, b"cdef".to_vec()));
        assert_eq!(ring.read(4, 1), (4, b"e".to_vec()));
        ring.push(b"0123456789");
        assert_eq!(ring.read(0, 10), (12, b"6789".to_vec()));
    }

    #[test]
    fn parses_terminal_options() {
        let args: Vec<String> = ["--socket", "/tmp/t.sock", "--cols", "120", "--rows", "40", "--", "/bin/sh", "-l"]
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        let options = parse_options(&args).unwrap();
        assert_eq!((options.cols, options.rows), (120, 40));
        assert_eq!(options.command, vec!["/bin/sh", "-l"]);
        assert!(
            parse_options(&[
                "--socket".into(),
                "/tmp/t.sock".into(),
                "--cols".into(),
                "0".into(),
                "--".into(),
                "sh".into()
            ])
            .is_err()
        );
    }
}
