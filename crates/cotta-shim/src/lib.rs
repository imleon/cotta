//! `cotta-shim`: holds one child's pipes (Claude Code, started by the Cotta daemon) so the child outlives daemon
//! restarts. Every stdout line is numbered and kept until the connected client acknowledges it; the client reaches the
//! shim over a private unix socket. The wire protocol is in PROTOCOL.md.

mod queue;
mod terminal;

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

/// The wire protocol (PROTOCOL.md). Raise it with any change a daemon must know about, together with the daemon's
/// `SHIM_PROTOCOL` (apps/daemon/src/claude-cli/shim-child.ts); a test there checks the two agree.
pub const PROTOCOL: u32 = 2;
/// This build: the package version and a hash of the sources (build.rs). The daemon retires a shim whose build is
/// not the one it would start now, once it is idle.
pub const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "+", env!("COTTA_SHIM_BUILD"));
const STDERR_TAIL_BYTES: usize = 64 * 1024;
const WRITE_CHUNK_BYTES: usize = 256 * 1024;
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const KILL_GRACE: Duration = Duration::from_secs(5);
const USAGE: &str = "usage: cotta-shim --version | cotta-shim terminal ... | cotta-shim claude --socket <path> [--cwd <dir>] [--spool-dir <dir>] [--queue-memory-bytes N] [--orphan-timeout-secs N] -- <command> [args...]";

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
            let _ = writeln!(file, "{} [cotta-shim {}] {message}", utc_now(), std::process::id());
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

/// The connected client. Its writer thread sends from the queue by sequence number, outside the state lock, so a slow
/// client never holds up the child's pipes and nothing but the write timeout drops it. Stderr is not kept in the queue:
/// it waits here until the writer takes it (bounded like the stderr tail; the oldest goes first).
struct Client {
    id: u64,
    stream: UnixStream,
    stderr: VecDeque<Vec<u8>>,
    stderr_bytes: usize,
}

impl Client {
    fn shutdown(self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
    }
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
    /// Stopping the child because no client came back; the shim exits once it has.
    orphaned: bool,
}

struct Shim {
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

/// Runs the shim with its arguments (those after `cotta-shim`, or after `cotta shim`).
pub fn main_with(args: &[String]) -> ExitCode {
    // A panic in any thread ends the whole shim, as the standalone build's `panic = "abort"` did: a shim missing a
    // thread would hold Claude Code without serving it. It now also runs inside the daemon's binary, built to unwind.
    let report = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        report(info);
        std::process::abort();
    }));
    if args.first().map(String::as_str) == Some("--version") {
        println!("cotta-shim {VERSION} protocol {PROTOCOL}");
        return ExitCode::SUCCESS;
    }
    if args.first().map(String::as_str) == Some("terminal") {
        return terminal::main(&args[1..]);
    }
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

fn run(options: Options) -> io::Result<()> {
    // Its own session: stopping the daemon's service (launchd stops the job's process group) leaves the shim be.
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
        "cotta-shim {VERSION} protocol {PROTOCOL} started child pid {} in {}",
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
            .unwrap_or_else(|| "shim".into())
    );
    let shim = Arc::new(Shim {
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
        let shim = shim.clone();
        thread::spawn(move || pump_stdout(&shim, stdout))
    };
    {
        let shim = shim.clone();
        thread::spawn(move || pump_stderr(&shim, stderr));
    }
    {
        let shim = shim.clone();
        thread::spawn(move || wait_child(&shim, child, stdout_thread));
    }
    {
        let shim = shim.clone();
        thread::spawn(move || accept_clients(&shim, listener));
    }

    supervise(&shim, &options);
    let _ = std::fs::remove_file(&options.socket);
    shim.state.lock().unwrap().queue.drop_spool();
    shim.log.line("exiting");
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
                format!("another shim listens on {}", path.display()),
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

fn drop_client(state: &mut State, shim: &Shim, id: u64, reason: &str) {
    if is_current(state, id) {
        if let Some(client) = state.client.take() {
            client.shutdown();
        }
        state.alone_since = Some(Instant::now());
        shim.log.line(&format!("client {id} disconnected ({reason})"));
        shim.changed.notify_all();
    }
}

fn is_current(state: &State, id: u64) -> bool {
    state.client.as_ref().is_some_and(|client| client.id == id)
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

fn pump_stdout(shim: &Shim, stdout: impl Read) {
    let mut reader = BufReader::new(stdout);
    while let Some(line) = read_line(&mut reader) {
        let mut state = shim.state.lock().unwrap();
        state.last_output = Instant::now();
        match state.queue.push(line.clone()) {
            Ok((_, spilled)) => {
                if spilled {
                    shim.log.line(&format!(
                        "spilled to {} ({} lines spooled)",
                        state.queue.spool_path().display(),
                        state.queue.spooled_lines()
                    ));
                }
                shim.changed.notify_all();
            }
            Err(error) => shim.log.line(&format!("could not keep line: {error}")),
        }
    }
}

fn pump_stderr(shim: &Shim, stderr: impl Read) {
    let mut reader = BufReader::new(stderr);
    while let Some(line) = read_line(&mut reader) {
        let mut state = shim.state.lock().unwrap();
        state.stderr_tail_bytes += line.len();
        state.stderr_tail.push_back(line.clone());
        while state.stderr_tail_bytes > STDERR_TAIL_BYTES {
            let Some(old) = state.stderr_tail.pop_front() else { break };
            state.stderr_tail_bytes -= old.len();
        }
        if let Some(client) = state.client.as_mut() {
            let frame = stderr_frame(&line);
            client.stderr_bytes += frame.len();
            client.stderr.push_back(frame);
            while client.stderr_bytes > STDERR_TAIL_BYTES {
                let Some(old) = client.stderr.pop_front() else { break };
                client.stderr_bytes -= old.len();
            }
            shim.changed.notify_all();
        }
    }
}

fn exit_json(status: std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("{{\"code\":{code}}}");
    }
    format!("{{\"signal\":\"{}\"}}", signal_name(status.signal().unwrap_or(0)))
}

/// `SIGTERM` for the common signals, the number for the rest.
fn signal_name(signal: libc::c_int) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGTERM => "SIGTERM".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        libc::SIGABRT => "SIGABRT".to_string(),
        libc::SIGSEGV => "SIGSEGV".to_string(),
        other => other.to_string(),
    }
}

/// Records the exit once every output line is queued, so `X` always follows the child's last `O`.
fn wait_child(shim: &Shim, mut child: Child, stdout_thread: thread::JoinHandle<()>) {
    let _ = stdout_thread.join();
    let status = child.wait();
    let exit = match status {
        Ok(status) => exit_json(status),
        Err(_) => "{\"code\":null}".to_string(),
    };
    let mut state = shim.state.lock().unwrap();
    shim.log.line(&format!("child exited {exit}"));
    state.child_exit = Some(exit);
    shim.changed.notify_all();
}

fn accept_clients(shim: &Arc<Shim>, listener: UnixListener) {
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let shim = shim.clone();
        thread::spawn(move || serve_client(&shim, stream));
    }
}

fn hello(shim: &Shim, state: &State) -> String {
    format!(
        "H {{\"shim\":\"cotta-shim\",\"protocol\":{PROTOCOL},\"mode\":\"claude\",\"version\":\"{}\",\"pid\":{},\"child_exited\":{}}}\n",
        VERSION,
        shim.child_pid,
        state.child_exit.as_deref().unwrap_or("null")
    )
}

fn serve_client(shim: &Arc<Shim>, stream: UnixStream) {
    let id = shim.next_client.fetch_add(1, Ordering::SeqCst);
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut reader = BufReader::new(stream);

    // Greeting and the stderr tail; the client then says where to resume.
    {
        let state = shim.state.lock().unwrap();
        let mut greeting = hello(shim, &state).into_bytes();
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
            shim.log.line(&format!("client {id} did not resume; closing"));
            return;
        }
    };

    // Become the client; the writer thread then sends everything after `resume_after`, replay and live alike.
    {
        let Ok(control_stream) = writer.try_clone() else { return };
        let mut state = shim.state.lock().unwrap();
        if let Some(previous) = state.client.take() {
            let previous_id = previous.id;
            previous.shutdown();
            shim.log.line(&format!("client {previous_id} replaced"));
        }
        state.client = Some(Client {
            id,
            stream: control_stream,
            stderr: VecDeque::new(),
            stderr_bytes: 0,
        });
        state.alone_since = None;
        shim.log.line(&format!("client {id} connected, resumes after {resume_after}"));
        shim.changed.notify_all();
    }
    {
        let shim = shim.clone();
        thread::spawn(move || write_client(&shim, id, writer, resume_after));
    }

    while let Some(line) = read_line(&mut reader) {
        if !handle_command(shim, id, &line) {
            break;
        }
    }
    let mut state = shim.state.lock().unwrap();
    drop_client(&mut state, shim, id, "closed");
}

/// Sends the client its stderr and every queued line after `cursor`, in chunks written outside the state lock, then the
/// exit once the child is gone and all its lines are sent. Returns when the client is replaced or closed, when a write
/// fails (the write timeout included), or after the exit.
fn write_client(shim: &Shim, id: u64, mut stream: UnixStream, mut cursor: u64) {
    loop {
        let mut out = Vec::new();
        let mut exit_sent = false;
        {
            let mut state = shim.state.lock().unwrap();
            loop {
                let Some(client) = state.client.as_mut().filter(|client| client.id == id) else {
                    return;
                };
                for frame in client.stderr.drain(..) {
                    out.extend_from_slice(&frame);
                }
                client.stderr_bytes = 0;
                if state.queue.last_seq() > cursor {
                    match state.queue.lines_after_limited(cursor, WRITE_CHUNK_BYTES) {
                        Ok(lines) => {
                            for (seq, line) in lines {
                                cursor = seq;
                                out.extend_from_slice(&output_frame(seq, &line));
                            }
                        }
                        Err(error) => {
                            shim.log.line(&format!("could not read the queue: {error}"));
                            drop_client(&mut state, shim, id, "queue unreadable");
                            return;
                        }
                    }
                }
                if state.queue.last_seq() <= cursor
                    && let Some(exit) = &state.child_exit
                {
                    out.extend_from_slice(format!("X {exit}\n").as_bytes());
                    exit_sent = true;
                }
                if !out.is_empty() {
                    break;
                }
                state = shim.changed.wait(state).unwrap();
            }
        }
        if stream.write_all(&out).is_err() {
            let mut state = shim.state.lock().unwrap();
            drop_client(&mut state, shim, id, "write failed");
            return;
        }
        if exit_sent {
            let mut state = shim.state.lock().unwrap();
            if is_current(&state, id) {
                state.exit_delivered = true;
                shim.changed.notify_all();
            }
            return;
        }
    }
}

fn parse_u64(bytes: &[u8]) -> Option<u64> {
    std::str::from_utf8(bytes).ok()?.trim().parse().ok()
}

/// One client line; false when the client is no longer the current one.
fn handle_command(shim: &Shim, id: u64, line: &[u8]) -> bool {
    if !is_current(&shim.state.lock().unwrap(), id) {
        return false;
    }
    match line.first() {
        Some(b'A') if line.get(1) == Some(&b' ') => {
            if let Some(seq) = parse_u64(&line[2..]) {
                let mut state = shim.state.lock().unwrap();
                state.queue.ack(seq);
                shim.changed.notify_all();
            }
        }
        Some(b'I') if line.get(1) == Some(&b' ') => {
            let mut stdin = shim.stdin.lock().unwrap();
            if let Some(pipe) = stdin.as_mut() {
                let mut input = line[2..].to_vec();
                input.push(b'\n');
                if pipe.write_all(&input).and_then(|_| pipe.flush()).is_err() {
                    shim.log.line("child stdin closed");
                    *stdin = None;
                }
            }
        }
        Some(b'E') if line.len() == 1 => {
            shim.stdin.lock().unwrap().take();
            shim.log.line("closed child stdin");
        }
        Some(b'K') if line.get(1) == Some(&b' ') => match signal_named(&line[2..]) {
            Some(signal) => {
                shim.log
                    .line(&format!("signal {} to the child", String::from_utf8_lossy(&line[2..])));
                signal_child(shim.child_pid, signal);
            }
            None => shim.log.line("ignored an unknown signal"),
        },
        _ => shim.log.line(&format!(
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
/// the orphan timeout), or the shim was asked to stop.
fn supervise(shim: &Shim, options: &Options) {
    let mut term_sent_at: Option<Instant> = None;
    let mut killed = false;
    loop {
        let state = shim.state.lock().unwrap();
        let (mut state, _) = shim.changed.wait_timeout(state, Duration::from_millis(200)).unwrap();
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
                shim.log.line(reason);
                state.orphaned = true;
                term_sent_at = Some(Instant::now());
                signal_child(shim.child_pid, libc::SIGTERM);
            }
        } else if !killed && term_sent_at.is_some_and(|at| at.elapsed() >= KILL_GRACE) {
            shim.log.line("the child did not stop; killing it");
            signal_child(shim.child_pid, libc::SIGKILL);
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
