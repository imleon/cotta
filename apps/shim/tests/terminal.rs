//! Runs the built `cotta-shim terminal` with a real shell in a pty and speaks its framing over the real socket.

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

static NEXT: AtomicU32 = AtomicU32::new(0);

fn temp_dir() -> PathBuf {
    let base = std::env::temp_dir();
    let base = if base.as_os_str().len() > 60 { PathBuf::from("/tmp") } else { base };
    let dir = base.join(format!("ct{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

struct Shim {
    process: Child,
    dir: PathBuf,
    socket: PathBuf,
}

impl Shim {
    /// `/bin/sh -c <script>` in a terminal; a plain prompt, so output is easy to match.
    fn start(script: &str, extra: &[&str]) -> Shim {
        let dir = temp_dir();
        let socket = dir.join("t.sock");
        let mut args: Vec<String> = vec!["terminal".into(), "--socket".into(), socket.display().to_string()];
        args.extend(extra.iter().map(|arg| arg.to_string()));
        args.extend(["--".into(), "/bin/sh".into(), "-c".into(), script.into()]);
        let process = Command::new(env!("CARGO_BIN_EXE_cotta-shim"))
            .args(&args)
            .env("PS1", "$ ")
            .stdin(Stdio::null())
            .spawn()
            .expect("shim starts");
        let deadline = Instant::now() + Duration::from_secs(10);
        while UnixStream::connect(&socket).is_err() {
            assert!(Instant::now() < deadline, "the socket");
            std::thread::sleep(Duration::from_millis(20));
        }
        Shim { process, dir, socket }
    }

    fn connect(&self) -> Client {
        let stream = UnixStream::connect(&self.socket).expect("connect");
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut client = Client {
            stream,
            output: Vec::new(),
            exit: None,
        };
        let hello = client.hello();
        assert!(
            hello.starts_with("H {\"shim\":\"cotta-shim\",\"protocol\":2,\"mode\":\"terminal\""),
            "{hello}"
        );
        client
    }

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
    }
}

impl Drop for Shim {
    fn drop(&mut self) {
        if self.process.try_wait().ok().flatten().is_none() {
            unsafe { kill(self.process.id() as i32, 15) };
            let deadline = Instant::now() + Duration::from_secs(5);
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
    stream: UnixStream,
    output: Vec<u8>,
    exit: Option<String>,
}

impl Client {
    fn hello(&mut self) -> String {
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        while byte[0] != b'\n' {
            self.stream.read_exact(&mut byte).expect("the greeting");
            line.push(byte[0]);
        }
        String::from_utf8(line).unwrap().trim_end().to_string()
    }

    fn send(&mut self, kind: u8, payload: &[u8]) {
        let mut frame = vec![kind];
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload);
        self.stream.write_all(&frame).unwrap();
    }

    fn type_line(&mut self, line: &str) {
        self.send(b'I', format!("{line}\n").as_bytes());
    }

    /// Reads one frame; false at the end of the connection.
    fn read_frame(&mut self) -> bool {
        let mut header = [0u8; 5];
        if self.stream.read_exact(&mut header).is_err() {
            return false;
        }
        let mut payload = vec![0u8; u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize];
        self.stream.read_exact(&mut payload).unwrap();
        match header[0] {
            b'O' => self.output.extend_from_slice(&payload),
            b'X' => self.exit = Some(String::from_utf8(payload).unwrap()),
            other => panic!("unexpected frame {:?}", other as char),
        }
        true
    }

    fn output_text(&self) -> String {
        String::from_utf8_lossy(&self.output).into_owned()
    }

    fn wait_for_output(&mut self, text: &str) {
        while !self.output_text().contains(text) {
            assert!(self.read_frame(), "connection ended before {text:?}; got {:?}", self.output_text());
        }
    }

    fn wait_for_exit(&mut self) -> String {
        while self.exit.is_none() {
            assert!(self.read_frame(), "connection ended before the exit; got {:?}", self.output_text());
        }
        self.exit.clone().unwrap()
    }
}

/// An interactive shell: `sh -i` reading the terminal.
const SHELL: &str = "exec /bin/sh -i";

#[test]
fn runs_a_shell_in_a_terminal_of_the_given_size() {
    let shim = Shim::start(SHELL, &["--cols", "120", "--rows", "40"]);
    let mut client = shim.connect();
    client.type_line("echo sum-$((40+2)); [ -t 0 ] && echo is-a-tty");
    client.wait_for_output("sum-42");
    client.wait_for_output("is-a-tty");
    client.type_line("stty size");
    client.wait_for_output("40 120");
    client.send(b'W', &[0, 100, 0, 30]);
    client.type_line("stty size");
    client.wait_for_output("30 100");
    client.type_line("exit 7");
    assert_eq!(client.wait_for_exit(), "{\"code\":7}");
    shim.expect_exit();
}

#[test]
fn keeps_running_without_a_client_and_replays_recent_output() {
    let shim = Shim::start(SHELL, &[]);
    let mut first = shim.connect();
    first.type_line("echo before-$((1+1))");
    first.wait_for_output("before-2");
    drop(first);
    std::thread::sleep(Duration::from_millis(200));

    // Nobody connected: the shell still runs and its output is kept.
    let mut second = shim.connect();
    second.wait_for_output("before-2");
    second.type_line("echo after-$((2+1))");
    second.wait_for_output("after-3");

    // A third client replaces the second, which the shim closes.
    let mut third = shim.connect();
    third.wait_for_output("after-3");
    while second.read_frame() {}
    third.type_line("exit");
    assert_eq!(third.wait_for_exit(), "{\"code\":0}");
    shim.expect_exit();
}

#[test]
fn replays_only_the_most_recent_bytes() {
    let shim = Shim::start(
        "i=0; while [ $i -lt 400 ]; do echo line-$i-padding-padding; i=$((i+1)); done; exec sleep 30",
        &["--replay-bytes", "1000"],
    );
    std::thread::sleep(Duration::from_millis(500));
    let mut client = shim.connect();
    client.wait_for_output("line-399-padding-padding");
    assert!(client.output.len() <= 1000, "{} bytes replayed", client.output.len());
    assert!(!client.output_text().contains("line-0-"));
}

#[test]
fn hanging_up_ends_the_shell_and_kills_a_group_that_ignores_it() {
    let shim = Shim::start(SHELL, &[]);
    let mut client = shim.connect();
    // Quoted so the terminal's echo of the typed line does not match: only the shell's output does.
    client.type_line("echo re\"\"ady");
    client.wait_for_output("ready");
    client.send(b'C', &[]);
    assert_eq!(client.wait_for_exit(), "{\"signal\":\"SIGHUP\"}");
    shim.expect_exit();

    let stubborn = Shim::start("trap '' HUP; echo ignoring; while :; do sleep 1; done", &[]);
    let mut client = stubborn.connect();
    client.wait_for_output("ignoring");
    let asked = Instant::now();
    client.send(b'C', &[]);
    assert_eq!(client.wait_for_exit(), "{\"signal\":\"SIGKILL\"}");
    assert!(asked.elapsed() >= Duration::from_millis(1500), "killed before the grace");
    stubborn.expect_exit();
}

#[test]
fn a_shell_that_exits_with_no_client_ends_the_shim() {
    let shim = Shim::start("echo bye; exit 3", &[]);
    shim.expect_exit();
}

#[test]
fn drops_a_client_that_sends_an_unknown_frame() {
    let shim = Shim::start(SHELL, &[]);
    let mut client = shim.connect();
    client.send(b'Q', &[]);
    while client.read_frame() {}
    let mut again = shim.connect();
    again.type_line("exit");
    assert_eq!(again.wait_for_exit(), "{\"code\":0}");
    shim.expect_exit();
}

unsafe extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}
