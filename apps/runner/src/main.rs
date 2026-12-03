//! `cotta-runner`: holds one child's pipes (Claude Code, started by the Cotta daemon) so the child outlives daemon
//! restarts. Every stdout line is numbered and kept until the connected client acknowledges it; the client reaches the
//! runner over a private unix socket. The wire protocol is in PROTOCOL.md.

mod queue;

use std::collections::VecDeque;
use std::fs::OpenOptions;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use queue::Queue;

const PROTOCOL: u32 = 1;
const STDERR_TAIL_BYTES: usize = 64 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const KILL_GRACE: Duration = Duration::from_secs(5);
const USAGE: &str = "usage: cotta-runner claude --socket <path> [--cwd <dir>] [--spool-dir <dir>] [--queue-memory-bytes N] [--orphan-timeout-secs N] -- <command> [args...]";

struct Options {
    socket: PathBuf,
    cwd: Option<PathBuf>,
    spool_dir: Option<PathBuf>,
    queue_memory_bytes: usize,
    orphan_timeout: Duration,
    command: Vec<String>,
}

fn parse_options(args: &[String]) -> Result<Options, String> {
    let mut args = args.iter();
    match args.next().map(String::as_str) {
        Some("claude") => {}
        Some("terminal") => return Err("terminal mode is not available yet".into()),
        _ => return Err(USAGE.into()),
    }
    let mut options = Options {
        socket: PathBuf::new(),
        cwd: None,
        spool_dir: None,
        queue_memory_bytes: 8 * 1024 * 1024,
        orphan_timeout: Duration::from_secs(6 * 60 * 60),
        command: Vec::new(),
    };
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().cloned().ok_or_else(|| format!("{name} needs a value"));
        match arg.as_str() {
            "--socket" => options.socket = PathBuf::from(value("--socket")?),
            "--cwd" => options.cwd = Some(PathBuf::from(value("--cwd")?)),
            "--spool-dir" => options.spool_dir = Some(PathBuf::from(value("--spool-dir")?)),
            "--queue-memory-bytes" => {
                options.queue_memory_bytes = value("--queue-memory-bytes")?
                    .parse()
                    .map_err(|_| "--queue-memory-bytes takes a number")?
            }
            "--orphan-timeout-secs" => {
                options.orphan_timeout = Duration::from_secs(
                    value("--orphan-timeout-secs")?
                        .parse()
                        .map_err(|_| "--orphan-timeout-secs takes a number")?,
                )
            }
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

/// Plain timestamped lines in `<socket>.log`: lifecycle only, never what flows through the pipes.
struct Log {
    file: Mutex<Option<std::fs::File>>,
}

impl Log {
    fn open(path: &Path) -> Log {
        // Created 0600 at once (and kept 0600 if it was there before).
        let file = OpenOptions::new().create(true).append(true).mode(0o600).open(path).ok();
        if file.is_some() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
        Log { file: Mutex::new(file) }
    }

    fn line(&self, message: &str) {
        if let Some(file) = self.file.lock().unwrap().as_mut() {
            let _ = writeln!(file, "{} [cotta-runner {}] {message}", utc_now(), std::process::id());
        }
    }
}

/// `2026-12-02T18:06:57Z`, without a time crate.
fn utc_now() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rest) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

struct Client {
    id: u64,
    stream: UnixStream,
}

struct State {
    queue: Queue,
    stderr_tail: VecDeque<Vec<u8>>,
    stderr_tail_bytes: usize,
    /// The exit as JSON (`{"code":0}`), once the child has exited and all its output is queued.
    child_exit: Option<String>,
    exit_delivered: bool,
    client: Option<Client>,
    /// Since when no client is connected (start, or the last disconnect).
    alone_since: Option<Instant>,
    last_output: Instant,
    /// Stopping the child because no client came back; the runner exits once it has.
    orphaned: bool,
}

struct Runner {
    state: Mutex<State>,
    changed: Condvar,
    stdin: Mutex<Option<ChildStdin>>,
    child_pid: u32,
    log: Log,
    next_client: AtomicU64,
}

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn request_stop(_signal: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let options = match parse_options(&args) {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    match run(options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("cotta-runner: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run(options: Options) -> io::Result<()> {
    // Its own session: stopping the daemon's service (launchd stops the job's process group) leaves the runner be.
    unsafe {
        libc::setsid();
        libc::signal(libc::SIGTERM, request_stop as *const () as libc::sighandler_t);
        libc::signal(libc::SIGINT, request_stop as *const () as libc::sighandler_t);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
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

    let mut command = Command::new(&options.command[0]);
    command
        .args(&options.command[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Its own process group, so a signal reaches the tools it started too.
    command.process_group(0);
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(&options.socket);
            return Err(io::Error::new(
                error.kind(),
                format!("could not start {}: {error}", options.command[0]),
            ));
        }
    };
    log.line(&format!(
        "started child pid {} in {}",
        child.id(),
        options.cwd.as_deref().unwrap_or(Path::new(".")).display()
    ));

    let spool_dir = options.spool_dir.clone().unwrap_or_else(|| socket_dir.clone());
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&spool_dir)?;
    let spool_name = format!(
        "{}.spool",
        options
            .socket
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "runner".into())
    );
    let runner = Arc::new(Runner {
        state: Mutex::new(State {
            queue: Queue::new(spool_dir.join(spool_name), options.queue_memory_bytes),
            stderr_tail: VecDeque::new(),
            stderr_tail_bytes: 0,
            child_exit: None,
            exit_delivered: false,
            client: None,
            alone_since: Some(Instant::now()),
            last_output: Instant::now(),
            orphaned: false,
        }),
        changed: Condvar::new(),
        stdin: Mutex::new(child.stdin.take()),
        child_pid: child.id(),
        log,
        next_client: AtomicU64::new(1),
    });

    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let stdout_thread = {
        let runner = runner.clone();
        thread::spawn(move || pump_stdout(&runner, stdout))
    };
    {
        let runner = runner.clone();
        thread::spawn(move || pump_stderr(&runner, stderr));
    }
    {
        let runner = runner.clone();
        thread::spawn(move || wait_child(&runner, child, stdout_thread));
    }
    {
        let runner = runner.clone();
        thread::spawn(move || accept_clients(&runner, listener));
    }

    supervise(&runner, &options);
    let _ = std::fs::remove_file(&options.socket);
    runner.state.lock().unwrap().queue.drop_spool();
    runner.log.line("exiting");
    Ok(())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Binds `path` readable and writable by this user only; a stale socket file goes, a live one is an error.
fn bind_private(path: &Path) -> io::Result<UnixListener> {
    if path.exists() {
        if UnixStream::connect(path).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!("another runner listens on {}", path.display()),
            ));
        }
        std::fs::remove_file(path)?;
    }
    let previous = unsafe { libc::umask(0o077) };
    let bound = UnixListener::bind(path);
    unsafe { libc::umask(previous) };
    let listener = bound?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Writes to the connected client; a client that cannot take it is dropped (it reconnects and resumes).
fn send(state: &mut State, runner: &Runner, line: &[u8]) {
    let Some(client) = state.client.as_mut() else { return };
    if client.stream.write_all(line).is_err() {
        let id = client.id;
        drop_client(state, runner, id, "write failed");
    }
}

fn drop_client(state: &mut State, runner: &Runner, id: u64, reason: &str) {
    if state.client.as_ref().is_some_and(|client| client.id == id) {
        if let Some(client) = state.client.take() {
            let _ = client.stream.shutdown(std::net::Shutdown::Both);
        }
        state.alone_since = Some(Instant::now());
        runner.log.line(&format!("client {id} disconnected ({reason})"));
        runner.changed.notify_all();
    }
}

fn output_frame(seq: u64, line: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(line.len() + 24);
    frame.extend_from_slice(format!("O {seq} ").as_bytes());
    frame.extend_from_slice(line);
    frame.push(b'\n');
    frame
}

fn stderr_frame(line: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(line.len() + 3);
    frame.extend_from_slice(b"S ");
    frame.extend_from_slice(line);
    frame.push(b'\n');
    frame
}

/// Reads one line (without its newline); the last line may lack one. None at the end.
fn read_line(reader: &mut impl BufRead) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    match reader.read_until(b'\n', &mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => {
            if line.last() == Some(&b'\n') {
                line.pop();
            }
            Some(line)
        }
    }
}

fn pump_stdout(runner: &Runner, stdout: impl Read) {
    let mut reader = BufReader::new(stdout);
    while let Some(line) = read_line(&mut reader) {
        let mut state = runner.state.lock().unwrap();
        state.last_output = Instant::now();
        match state.queue.push(line.clone()) {
            Ok((seq, spilled)) => {
                if spilled {
                    runner.log.line(&format!(
                        "spilled to {} ({} lines spooled)",
                        state.queue.spool_path().display(),
                        state.queue.spooled_lines()
                    ));
                }
                send(&mut state, runner, &output_frame(seq, &line));
            }
            Err(error) => runner.log.line(&format!("could not keep line: {error}")),
        }
    }
}

fn pump_stderr(runner: &Runner, stderr: impl Read) {
    let mut reader = BufReader::new(stderr);
    while let Some(line) = read_line(&mut reader) {
        let mut state = runner.state.lock().unwrap();
        state.stderr_tail_bytes += line.len();
        state.stderr_tail.push_back(line.clone());
        while state.stderr_tail_bytes > STDERR_TAIL_BYTES {
            let Some(old) = state.stderr_tail.pop_front() else { break };
            state.stderr_tail_bytes -= old.len();
        }
        send(&mut state, runner, &stderr_frame(&line));
    }
}

fn exit_json(status: std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("{{\"code\":{code}}}");
    }
    let signal = status.signal().unwrap_or(0);
    let name = match signal {
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGTERM => "SIGTERM".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        libc::SIGABRT => "SIGABRT".to_string(),
        libc::SIGSEGV => "SIGSEGV".to_string(),
        other => other.to_string(),
    };
    format!("{{\"signal\":\"{name}\"}}")
}

/// Records the exit once every output line is queued, so `X` always follows the child's last `O`.
fn wait_child(runner: &Runner, mut child: Child, stdout_thread: thread::JoinHandle<()>) {
    let _ = stdout_thread.join();
    let status = child.wait();
    let exit = match status {
        Ok(status) => exit_json(status),
        Err(_) => "{\"code\":null}".to_string(),
    };
    let mut state = runner.state.lock().unwrap();
    runner.log.line(&format!("child exited {exit}"));
    state.child_exit = Some(exit.clone());
    if state.client.is_some() {
        send(&mut state, runner, format!("X {exit}\n").as_bytes());
        state.exit_delivered = state.client.is_some();
    }
    runner.changed.notify_all();
}

fn accept_clients(runner: &Arc<Runner>, listener: UnixListener) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let runner = runner.clone();
        thread::spawn(move || serve_client(&runner, stream));
    }
}

fn hello(runner: &Runner, state: &State) -> String {
    format!(
        "H {{\"runner\":\"cotta-runner\",\"protocol\":{PROTOCOL},\"mode\":\"claude\",\"version\":\"{}\",\"pid\":{},\"child_exited\":{}}}\n",
        env!("CARGO_PKG_VERSION"),
        runner.child_pid,
        state.child_exit.as_deref().unwrap_or("null")
    )
}

fn serve_client(runner: &Runner, stream: UnixStream) {
    let id = runner.next_client.fetch_add(1, Ordering::SeqCst);
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);

    // Greeting and the stderr tail; the client then says where to resume.
    {
        let state = runner.state.lock().unwrap();
        let mut greeting = hello(runner, &state).into_bytes();
        for line in &state.stderr_tail {
            greeting.extend_from_slice(&stderr_frame(line));
        }
        drop(state);
        if writer.write_all(&greeting).is_err() {
            return;
        }
    }
    let resume_after = match read_line(&mut reader)
        .as_deref()
        .and_then(|line| line.strip_prefix(b"R "))
        .and_then(parse_u64)
    {
        Some(seq) => seq,
        None => {
            runner.log.line(&format!("client {id} did not resume; closing"));
            return;
        }
    };

    // Replay and become the client under one lock, so no live line is missed or sent twice.
    {
        let mut state = runner.state.lock().unwrap();
        if let Some(previous) = state.client.take() {
            let _ = previous.stream.shutdown(std::net::Shutdown::Both);
            runner.log.line(&format!("client {} replaced", previous.id));
        }
        let mut replay = Vec::new();
        match state.queue.lines_after(resume_after) {
            Ok(lines) => {
                for (seq, line) in lines {
                    replay.extend_from_slice(&output_frame(seq, &line));
                }
            }
            Err(error) => runner.log.line(&format!("could not read the queue: {error}")),
        }
        if let Some(exit) = &state.child_exit {
            replay.extend_from_slice(format!("X {exit}\n").as_bytes());
        }
        if writer.write_all(&replay).is_err() {
            // The previous client is gone and this one could not take the replay: no client now, so the orphan
            // timeout starts from here (without this it never would).
            state.alone_since = Some(Instant::now());
            runner.log.line(&format!("client {id} could not take the replay; closing"));
            runner.changed.notify_all();
            return;
        }
        if state.child_exit.is_some() {
            state.exit_delivered = true;
        }
        state.client = Some(Client { id, stream: writer });
        state.alone_since = None;
        runner.log.line(&format!("client {id} connected, resumed after {resume_after}"));
        runner.changed.notify_all();
    }

    while let Some(line) = read_line(&mut reader) {
        if !handle_command(runner, id, &line) {
            break;
        }
    }
    let mut state = runner.state.lock().unwrap();
    drop_client(&mut state, runner, id, "closed");
}

fn parse_u64(bytes: &[u8]) -> Option<u64> {
    std::str::from_utf8(bytes).ok()?.trim().parse().ok()
}

/// One client line; false when the client is no longer the current one.
fn handle_command(runner: &Runner, id: u64, line: &[u8]) -> bool {
    if !runner.state.lock().unwrap().client.as_ref().is_some_and(|client| client.id == id) {
        return false;
    }
    match line.first() {
        Some(b'A') if line.get(1) == Some(&b' ') => {
            if let Some(seq) = parse_u64(&line[2..]) {
                let mut state = runner.state.lock().unwrap();
                state.queue.ack(seq);
                runner.changed.notify_all();
            }
        }
        Some(b'I') if line.get(1) == Some(&b' ') => {
            let mut stdin = runner.stdin.lock().unwrap();
            if let Some(pipe) = stdin.as_mut() {
                let mut input = line[2..].to_vec();
                input.push(b'\n');
                if pipe.write_all(&input).and_then(|_| pipe.flush()).is_err() {
                    runner.log.line("child stdin closed");
                    *stdin = None;
                }
            }
        }
        Some(b'E') if line.len() == 1 => {
            runner.stdin.lock().unwrap().take();
            runner.log.line("closed child stdin");
        }
        Some(b'K') if line.get(1) == Some(&b' ') => match signal_named(&line[2..]) {
            Some(signal) => {
                runner
                    .log
                    .line(&format!("signal {} to the child", String::from_utf8_lossy(&line[2..])));
                signal_child(runner.child_pid, signal);
            }
            None => runner.log.line("ignored an unknown signal"),
        },
        _ => runner.log.line(&format!(
            "ignored a client line starting {:?}",
            line.first().map(|byte| *byte as char)
        )),
    }
    true
}

fn signal_named(name: &[u8]) -> Option<libc::c_int> {
    match std::str::from_utf8(name).ok()?.trim().trim_start_matches("SIG") {
        "TERM" => Some(libc::SIGTERM),
        "INT" => Some(libc::SIGINT),
        "KILL" => Some(libc::SIGKILL),
        _ => None,
    }
}

/// To the child's process group (it leads its own), so its tools hear it too.
fn signal_child(pid: u32, signal: libc::c_int) {
    unsafe {
        if libc::kill(-(pid as libc::pid_t), signal) != 0 {
            libc::kill(pid as libc::pid_t, signal);
        }
    }
}

/// Waits until it is time to go: the child has exited and its output and exit reached a client (or nobody came for
/// the orphan timeout), or the runner was asked to stop.
fn supervise(runner: &Runner, options: &Options) {
    let mut term_sent_at: Option<Instant> = None;
    let mut killed = false;
    loop {
        let state = runner.state.lock().unwrap();
        let (mut state, _) = runner.changed.wait_timeout(state, Duration::from_millis(200)).unwrap();
        let orphan = state.alone_since.is_some_and(|since| since.elapsed() >= options.orphan_timeout);
        let stop = STOP_REQUESTED.load(Ordering::SeqCst);

        if state.child_exit.is_some() {
            if stop || state.orphaned || orphan || (state.exit_delivered && state.queue.is_empty()) {
                return;
            }
            continue;
        }

        if term_sent_at.is_none() {
            let reason = if stop {
                Some("asked to stop; stopping the child")
            } else if orphan && state.last_output.elapsed() >= options.orphan_timeout {
                Some("no client and no output for the orphan timeout; stopping the child")
            } else {
                None
            };
            if let Some(reason) = reason {
                runner.log.line(reason);
                state.orphaned = true;
                term_sent_at = Some(Instant::now());
                signal_child(runner.child_pid, libc::SIGTERM);
            }
        } else if !killed && term_sent_at.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
            runner.log.line("the child did not stop; killing it");
            signal_child(runner.child_pid, libc::SIGKILL);
            killed = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn parses_the_command_after_the_separator() {
        let options = parse_options(&args(&[
            "claude",
            "--socket",
            "/tmp/r.sock",
            "--queue-memory-bytes",
            "10",
            "--",
            "claude",
            "-p",
            "--x",
        ]))
        .unwrap();
        assert_eq!(options.socket, PathBuf::from("/tmp/r.sock"));
        assert_eq!(options.queue_memory_bytes, 10);
        assert_eq!(options.command, args(&["claude", "-p", "--x"]));
        assert!(parse_options(&args(&["claude", "--socket", "/tmp/r.sock"])).is_err());
        assert!(parse_options(&args(&["terminal", "--socket", "/tmp/r.sock", "--", "sh"])).is_err());
        assert!(parse_options(&args(&["claude", "--bogus"])).is_err());
    }

    #[test]
    fn formats_exits_and_frames() {
        assert_eq!(exit_json(std::process::ExitStatus::from_raw(0)), "{\"code\":0}");
        assert_eq!(
            exit_json(std::process::ExitStatus::from_raw(libc::SIGTERM)),
            "{\"signal\":\"SIGTERM\"}"
        );
        assert_eq!(output_frame(7, b"a b"), b"O 7 a b\n");
        assert_eq!(utc_now().len(), 20);
    }
}
