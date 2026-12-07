//! Runs the built `cotta-shim` against small shell children and speaks its protocol over the real socket.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

static NEXT: AtomicU32 = AtomicU32::new(0);

/// A fresh private directory; short, since a unix socket path is limited to about 100 bytes.
fn temp_dir() -> PathBuf {
    let base = std::env::temp_dir();
    let base = if base.as_os_str().len() > 60 { PathBuf::from("/tmp") } else { base };
    let dir = base.join(format!("cs{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

struct Shim {
    process: Child,
    dir: PathBuf,
    socket: PathBuf,
}

impl Shim {
    fn start(script: &str, extra: &[&str]) -> Shim {
        let dir = temp_dir();
        let socket = dir.join("s.sock");
        let mut args: Vec<String> = vec!["claude".into(), "--socket".into(), socket.display().to_string()];
        args.extend(extra.iter().map(|arg| arg.to_string()));
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), script.into()]);
        let process = Command::new(env!("CARGO_BIN_EXE_cotta-shim"))
            .args(&args)
            .stdin(Stdio::null())
            .spawn()
            .expect("shim starts");
        wait_for(|| UnixStream::connect(&socket).is_ok(), "the socket");
        Shim { process, dir, socket }
    }

    fn connect(&self, resume_after: u64) -> Client {
        let stream = UnixStream::connect(&self.socket).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut client = Client {
            reader: BufReader::new(stream.try_clone().unwrap()),
            writer: stream,
        };
        let hello = client.line();
        assert!(
            hello.starts_with("H {\"shim\":\"cotta-shim\",\"protocol\":2,\"mode\":\"claude\""),
            "{hello}"
        );
        client.send(&format!("R {resume_after}"));
        client
    }

    /// Waits until the shim has seen `count` clients close. It reads a client's lines in order, so by then it has
    /// handled everything they sent (an acknowledgement read after another client took over would be ignored).
    fn wait_closed(&self, count: usize) {
        let log = self.dir.join("s.sock.log");
        wait_for(
            || std::fs::read_to_string(&log).is_ok_and(|text| text.matches("disconnected (closed)").count() >= count),
            "the client to close",
        );
    }

    /// Waits for the shim to exit on its own, and checks it cleaned up after itself.
    fn expect_exit(mut self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                assert!(status.success(), "{status:?}");
                break;
            }
            assert!(Instant::now() < deadline, "the shim did not exit");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!self.socket.exists(), "socket left behind");
        assert!(!self.dir.join("s.sock.spool").exists(), "spool left behind");
    }
}

impl Drop for Shim {
    fn drop(&mut self) {
        // Asked to stop, the shim stops its child too; SIGKILL alone would leave the child behind.
        if self.process.try_wait().ok().flatten().is_none() {
            unsafe { libc_kill(self.process.id() as i32, 15) };
            let deadline = Instant::now() + Duration::from_secs(8);
            while self.process.try_wait().ok().flatten().is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Client {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
}

impl Client {
    fn line(&mut self) -> String {
        let mut line = String::new();
        self.reader.read_line(&mut line).expect("a line from the shim");
        assert!(line.ends_with('\n'), "connection ended early: {line:?}");
        line.pop();
        line
    }

    fn lines(&mut self, count: usize) -> Vec<String> {
        (0..count).map(|_| self.line()).collect()
    }

    fn send(&mut self, line: &str) {
        self.writer.write_all(format!("{line}\n").as_bytes()).unwrap();
    }
}

fn wait_for(mut ready: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn numbers_lines_sends_the_exit_last_and_leaves_once_acknowledged() {
    let shim = Shim::start("printf 'a\\nb c\\n\\n{\"x\":1}\\n'", &[]);
    let mut client = shim.connect(0);
    assert_eq!(client.lines(5), vec!["O 1 a", "O 2 b c", "O 3 ", "O 4 {\"x\":1}", "X {\"code\":0}"]);
    client.send("A 4");
    shim.expect_exit();
}

#[test]
fn a_reconnecting_client_gets_only_what_it_has_not_acknowledged() {
    let shim = Shim::start("printf '1\\n2\\n3\\n'; exec sleep 30", &[]);
    let mut first = shim.connect(0);
    assert_eq!(first.lines(3), vec!["O 1 1", "O 2 2", "O 3 3"]);
    first.send("A 1");
    drop(first);
    shim.wait_closed(1);

    let mut second = shim.connect(0);
    assert_eq!(second.lines(2), vec!["O 2 2", "O 3 3"]);
    drop(second);
    let mut third = shim.connect(2);
    assert_eq!(third.line(), "O 3 3");
    third.send("K TERM");
    assert_eq!(third.line(), "X {\"signal\":\"SIGTERM\"}");
    third.send("A 3");
    shim.expect_exit();
}

#[test]
fn a_new_client_replaces_the_old_one() {
    let shim = Shim::start("printf 'x\\n'; exec sleep 30", &[]);
    let mut first = shim.connect(0);
    assert_eq!(first.line(), "O 1 x");
    let mut second = shim.connect(0);
    assert_eq!(second.line(), "O 1 x");
    let mut rest = String::new();
    assert_eq!(first.reader.read_line(&mut rest).unwrap(), 0, "the old client is closed");
    second.send("K KILL");
    assert_eq!(second.line(), "X {\"signal\":\"SIGKILL\"}");
    second.send("A 1");
    shim.expect_exit();
}

#[test]
fn input_and_end_of_input_reach_the_child() {
    let shim = Shim::start("cat", &[]);
    let mut client = shim.connect(0);
    client.send("I hello world");
    assert_eq!(client.line(), "O 1 hello world");
    client.send("I {\"type\":\"user\"}");
    assert_eq!(client.line(), "O 2 {\"type\":\"user\"}");
    client.send("Z ignored");
    client.send("E");
    assert_eq!(client.line(), "X {\"code\":0}");
    client.send("A 2");
    shim.expect_exit();
}

#[test]
fn replays_recent_stderr_after_the_greeting() {
    let shim = Shim::start("echo first >&2; echo second >&2; echo out; exec sleep 30", &[]);
    wait_for(
        || std::fs::read_to_string(shim.socket.with_extension("sock.log")).is_ok(),
        "the log",
    );
    std::thread::sleep(Duration::from_millis(300));
    let mut client = shim.connect(0);
    assert_eq!(client.lines(3), vec!["S first", "S second", "O 1 out"]);
    client.send("K KILL");
    assert_eq!(client.line(), "X {\"signal\":\"SIGKILL\"}");
    client.send("A 1");
    shim.expect_exit();
}

#[test]
fn reports_its_build_and_protocol() {
    let output = Command::new(env!("CARGO_BIN_EXE_cotta-shim")).arg("--version").output().unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    let words: Vec<&str> = text.split_whitespace().collect();
    assert_eq!(words.len(), 4, "{text}");
    assert_eq!((words[0], words[2], words[3]), ("cotta-shim", "protocol", "2"));
    let (package, build) = words[1].split_once('+').expect("version+build");
    assert_eq!(package, env!("CARGO_PKG_VERSION"));
    assert_eq!(build.len(), 12);

    // The greeting carries the same build.
    let shim = Shim::start("exec sleep 30", &[]);
    let stream = UnixStream::connect(&shim.socket).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut hello = String::new();
    BufReader::new(stream).read_line(&mut hello).unwrap();
    assert!(hello.contains(&format!("\"version\":\"{}\"", words[1])), "{hello}");
}

#[test]
fn keeps_the_socket_private() {
    let shim = Shim::start("sleep 30", &[]);
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&shim.socket), 0o600);
    assert_eq!(mode(&shim.dir), 0o700);
}

#[test]
fn spills_past_its_memory_and_replays_everything_in_order() {
    let shim = Shim::start(
        "i=1; while [ $i -le 200 ]; do echo \"line-$i\"; i=$((i+1)); done",
        &["--queue-memory-bytes", "64"],
    );
    wait_for(|| shim.dir.join("s.sock.spool").exists(), "the spool file");
    // Let the child finish before connecting, so all of it comes from the queue.
    std::thread::sleep(Duration::from_millis(300));
    let mut client = shim.connect(0);
    let lines = client.lines(201);
    for (index, line) in lines[..200].iter().enumerate() {
        assert_eq!(line, &format!("O {} line-{}", index + 1, index + 1));
    }
    assert_eq!(lines[200], "X {\"code\":0}");
    client.send("A 200");
    shim.expect_exit();
}

#[test]
fn stops_the_child_and_leaves_when_asked_to_stop() {
    let shim = Shim::start("trap 'exit 7' TERM; while :; do sleep 0.1; done", &[]);
    unsafe { libc_kill(shim.process.id() as i32, 15) };
    shim.expect_exit();
}

#[test]
fn stops_an_orphaned_quiet_child() {
    let shim = Shim::start("sleep 60", &["--orphan-timeout-secs", "1"]);
    shim.expect_exit();
}

#[test]
fn a_stalled_client_blocks_neither_the_child_nor_a_new_client() {
    // ~1 MiB across 2000 lines: far more than the unix socket buffer holds, so the writer to the stalled client blocks.
    let shim = Shim::start(
        "pad=$(printf '%0500d' 0); i=1; while [ $i -le 2000 ]; do printf 'line-%d-%s\\n' \"$i\" \"$pad\"; i=$((i+1)); done",
        &["--queue-memory-bytes", "65536"],
    );
    // Connect and resume, then never read from this socket.
    let _stalled = shim.connect(0);
    // The child still writes everything and exits: nothing it writes waits on the client.
    let log_path = shim.socket.with_extension("sock.log");
    wait_for(
        || {
            std::fs::read_to_string(&log_path)
                .map(|log| log.contains("child exited"))
                .unwrap_or(false)
        },
        "the child to exit while the client is stalled",
    );

    // A new client replaces the stalled one at once and receives every line in order.
    let mut healthy = shim.connect(0);
    for i in 1..=2000 {
        let line = healthy.line();
        assert!(
            line.starts_with(&format!("O {i} line-{i}-")),
            "unexpected line {i}: {}",
            &line[..line.len().min(40)]
        );
    }
    assert_eq!(healthy.line(), "X {\"code\":0}");
    healthy.send("A 2000");
    shim.expect_exit();
}

#[test]
fn a_client_that_pauses_during_a_burst_keeps_its_connection() {
    // A daemon whose event loop stalls for a moment while Claude Code writes many lines must not lose the turn: only
    // the write timeout drops a client, not how much is waiting for it.
    let shim = Shim::start(
        "i=1; while [ $i -le 5000 ]; do printf 'burst-%d\\n' \"$i\"; i=$((i+1)); done; cat",
        &[],
    );
    let mut client = shim.connect(0);
    let log_path = shim.socket.with_extension("sock.log");
    std::thread::sleep(Duration::from_secs(2));
    for i in 1..=5000 {
        assert_eq!(client.line(), format!("O {i} burst-{i}"));
    }
    let log = std::fs::read_to_string(&log_path).unwrap_or_default();
    assert!(!log.contains("disconnected"), "the client was dropped: {log}");
    client.send("I still-here");
    assert_eq!(client.line(), "O 5001 still-here");
    client.send("E");
    assert_eq!(client.line(), "X {\"code\":0}");
    client.send("A 5001");
    shim.expect_exit();
}

#[test]
fn replays_multi_chunk_spool_in_order_and_switches_seamlessly_to_live_output() {
    // Write ~600 KiB (> 256 KiB WRITE_CHUNK_BYTES) to trigger multiple spool replay chunks, then echo live stdin.
    let shim = Shim::start(
        "pad=$(printf '%0600d' 0); i=1; while [ $i -le 1000 ]; do printf 'spooled-%d-%s\\n' \"$i\" \"$pad\"; i=$((i+1)); done; cat",
        &["--queue-memory-bytes", "32768"],
    );
    wait_for(|| shim.dir.join("s.sock.spool").exists(), "the spool file");
    std::thread::sleep(Duration::from_millis(300));

    let mut client = shim.connect(0);
    for i in 1..=1000 {
        let line = client.line();
        assert!(
            line.starts_with(&format!("O {i} spooled-{i}-")),
            "unexpected spooled line {i}: {}",
            &line[..line.len().min(40)]
        );
    }
    client.send("I live-after-replay");
    assert_eq!(client.line(), "O 1001 live-after-replay");
    client.send("E");
    assert_eq!(client.line(), "X {\"code\":0}");
    client.send("A 1001");
    shim.expect_exit();
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, signal: i32) -> i32;
}
