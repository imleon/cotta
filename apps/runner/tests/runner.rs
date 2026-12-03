//! Runs the built `cotta-runner` against small shell children and speaks its protocol over the real socket.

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
    let dir = base.join(format!("cr{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

struct Runner {
    process: Child,
    dir: PathBuf,
    socket: PathBuf,
}

impl Runner {
    fn start(script: &str, extra: &[&str]) -> Runner {
        let dir = temp_dir();
        let socket = dir.join("r.sock");
        let mut args: Vec<String> = vec!["claude".into(), "--socket".into(), socket.display().to_string()];
        args.extend(extra.iter().map(|arg| arg.to_string()));
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), script.into()]);
        let process = Command::new(env!("CARGO_BIN_EXE_cotta-runner"))
            .args(&args)
            .stdin(Stdio::null())
            .spawn()
            .expect("runner starts");
        wait_for(|| UnixStream::connect(&socket).is_ok(), "the socket");
        Runner { process, dir, socket }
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
            hello.starts_with("H {\"runner\":\"cotta-runner\",\"protocol\":1,\"mode\":\"claude\""),
            "{hello}"
        );
        client.send(&format!("R {resume_after}"));
        client
    }

    /// Waits for the runner to exit on its own, and checks it cleaned up after itself.
    fn expect_exit(mut self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                assert!(status.success(), "{status:?}");
                break;
            }
            assert!(Instant::now() < deadline, "the runner did not exit");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!self.socket.exists(), "socket left behind");
        assert!(!self.dir.join("r.sock.spool").exists(), "spool left behind");
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        // Asked to stop, the runner stops its child too; SIGKILL alone would leave the child behind.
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
        self.reader.read_line(&mut line).expect("a line from the runner");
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
    let runner = Runner::start("printf 'a\\nb c\\n\\n{\"x\":1}\\n'", &[]);
    let mut client = runner.connect(0);
    assert_eq!(client.lines(5), vec!["O 1 a", "O 2 b c", "O 3 ", "O 4 {\"x\":1}", "X {\"code\":0}"]);
    client.send("A 4");
    runner.expect_exit();
}

#[test]
fn a_reconnecting_client_gets_only_what_it_has_not_acknowledged() {
    let runner = Runner::start("printf '1\\n2\\n3\\n'; sleep 30", &[]);
    let mut first = runner.connect(0);
    assert_eq!(first.lines(3), vec!["O 1 1", "O 2 2", "O 3 3"]);
    first.send("A 1");
    drop(first);

    let mut second = runner.connect(0);
    assert_eq!(second.lines(2), vec!["O 2 2", "O 3 3"]);
    drop(second);
    let mut third = runner.connect(2);
    assert_eq!(third.line(), "O 3 3");
    third.send("K TERM");
    assert_eq!(third.line(), "X {\"signal\":\"SIGTERM\"}");
    third.send("A 3");
    runner.expect_exit();
}

#[test]
fn a_new_client_replaces_the_old_one() {
    let runner = Runner::start("printf 'x\\n'; sleep 30", &[]);
    let mut first = runner.connect(0);
    assert_eq!(first.line(), "O 1 x");
    let mut second = runner.connect(0);
    assert_eq!(second.line(), "O 1 x");
    let mut rest = String::new();
    assert_eq!(first.reader.read_line(&mut rest).unwrap(), 0, "the old client is closed");
    second.send("K KILL");
    assert_eq!(second.line(), "X {\"signal\":\"SIGKILL\"}");
    second.send("A 1");
    runner.expect_exit();
}

#[test]
fn input_and_end_of_input_reach_the_child() {
    let runner = Runner::start("cat", &[]);
    let mut client = runner.connect(0);
    client.send("I hello world");
    assert_eq!(client.line(), "O 1 hello world");
    client.send("I {\"type\":\"user\"}");
    assert_eq!(client.line(), "O 2 {\"type\":\"user\"}");
    client.send("Z ignored");
    client.send("E");
    assert_eq!(client.line(), "X {\"code\":0}");
    client.send("A 2");
    runner.expect_exit();
}

#[test]
fn replays_recent_stderr_after_the_greeting() {
    let runner = Runner::start("echo first >&2; echo second >&2; echo out; sleep 30", &[]);
    wait_for(
        || std::fs::read_to_string(runner.socket.with_extension("sock.log")).is_ok(),
        "the log",
    );
    std::thread::sleep(Duration::from_millis(300));
    let mut client = runner.connect(0);
    assert_eq!(client.lines(3), vec!["S first", "S second", "O 1 out"]);
    client.send("K KILL");
    assert_eq!(client.line(), "X {\"signal\":\"SIGKILL\"}");
    client.send("A 1");
    runner.expect_exit();
}

#[test]
fn keeps_the_socket_private() {
    let runner = Runner::start("sleep 30", &[]);
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&runner.socket), 0o600);
    assert_eq!(mode(&runner.dir), 0o700);
}

#[test]
fn spills_past_its_memory_and_replays_everything_in_order() {
    let runner = Runner::start(
        "i=1; while [ $i -le 200 ]; do echo \"line-$i\"; i=$((i+1)); done",
        &["--queue-memory-bytes", "64"],
    );
    wait_for(|| runner.dir.join("r.sock.spool").exists(), "the spool file");
    // Let the child finish before connecting, so all of it comes from the queue.
    std::thread::sleep(Duration::from_millis(300));
    let mut client = runner.connect(0);
    let lines = client.lines(201);
    for (index, line) in lines[..200].iter().enumerate() {
        assert_eq!(line, &format!("O {} line-{}", index + 1, index + 1));
    }
    assert_eq!(lines[200], "X {\"code\":0}");
    client.send("A 200");
    runner.expect_exit();
}

#[test]
fn stops_the_child_and_leaves_when_asked_to_stop() {
    let runner = Runner::start("trap 'exit 7' TERM; while :; do sleep 0.1; done", &[]);
    unsafe { libc_kill(runner.process.id() as i32, 15) };
    runner.expect_exit();
}

#[test]
fn stops_an_orphaned_quiet_child() {
    let runner = Runner::start("sleep 60", &["--orphan-timeout-secs", "1"]);
    runner.expect_exit();
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, signal: i32) -> i32;
}
