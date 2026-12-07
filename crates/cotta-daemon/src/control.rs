//! Running the server: one per home, held by a lock; `cotta start` (through the login service when installed, else in
//! the background), `stop`, `restart`, `status` (and `status --json`, which the app reads), `service` and `uninstall`.
//! The wording is the TS daemon's.
use std::fs::File;
use std::os::fd::AsRawFd;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::home::Home;
use crate::service;

const START_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// The server's hold on its home, for as long as it runs (the system drops it when the process ends, however it ends).
pub struct ServerLock(#[allow(dead_code)] File);

fn lock_file(home: &Home) -> std::io::Result<File> {
    crate::home::private_dir(&home.root)?;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(home.lock_file())
}

/// Takes the lock; none when another server holds it. Clears the last server's pid record.
pub fn acquire(home: &Home) -> anyhow::Result<Option<ServerLock>> {
    let file = lock_file(home)?;
    // SAFETY: flock on a descriptor this process owns.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Ok(None);
    }
    let _ = std::fs::remove_file(home.pid_file());
    Ok(Some(ServerLock(file)))
}

/// Whether a server holds the lock.
pub fn is_locked(home: &Home) -> bool {
    if !home.lock_file().exists() {
        return false;
    }
    let Ok(file) = lock_file(home) else { return false };
    // SAFETY: flock on a descriptor this process owns; closing it releases what this took.
    unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) != 0 }
}

/// The running server. `port` is none until it listens on loopback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PidRecord {
    pub pid: u32,
    pub host: String,
    pub port: Option<u16>,
    pub started_at: u64,
}

impl PidRecord {
    /// Where the server listens on loopback, or none while it is still setting up.
    pub fn url(&self) -> Option<String> {
        self.port.map(|port| crate::direct::direct_url(&self.host, port))
    }
}

pub fn read_pid(home: &Home) -> Option<PidRecord> {
    serde_json::from_slice(&std::fs::read(home.pid_file()).ok()?).ok()
}

/// The pid record outlives the lock: the next server clears it, and `cotta stop` can still find one stuck in shutdown.
pub fn write_pid(home: &Home, record: &PidRecord) -> std::io::Result<()> {
    crate::home::write_atomic(&home.pid_file(), serde_json::to_string(record)?.as_bytes(), 0o600)
}

/// Whether the server answers where it listens (its health, on loopback; the certificate is this machine's own).
pub async fn responds(record: &PidRecord) -> bool {
    let Some(url) = record.url() else { return false };
    let Ok(client) = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return false;
    };
    match client.get(format!("{url}/api/v2/machine/health")).send().await {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

fn log_tail(home: &Home, lines: usize) -> String {
    let text = std::fs::read_to_string(home.log_file()).unwrap_or_default();
    let all: Vec<&str> = text.trim_end().lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

fn report_already_running(home: &Home) -> i32 {
    match read_pid(home) {
        Some(record) => {
            let at = record.url().map(|u| format!(" at {u}")).unwrap_or_default();
            eprintln!("Cotta is already running{at} (pid {}).", record.pid);
        }
        None => eprintln!("Cotta is already running."),
    }
    1
}

fn user_home() -> std::path::PathBuf {
    std::env::var_os("HOME").unwrap_or_else(|| "/".into()).into()
}

/// `cotta start`: through the installed service when there is one, so launchd or systemd keeps it; else a detached
/// process. Waits until it answers.
pub async fn start_background(home: &Home) -> anyhow::Result<i32> {
    if is_locked(home) {
        return Ok(report_already_running(home));
    }
    // Only the installed daemon's home has a service; a development home always starts its own process.
    if home.is_default() {
        let platform = service::platform(&user_home(), &service::System);
        match service::start(&platform, &service::System) {
            service::Started::Yes => return Ok(await_start(home, None, " by its service").await),
            service::Started::Failed => return Ok(1),
            service::Started::NoService => {}
        }
    }
    use std::os::unix::process::CommandExt;
    crate::home::private_dir(&home.root)?;
    let log = std::fs::OpenOptions::new().create(true).append(true).open(home.log_file())?;
    let mut child = std::process::Command::new(std::env::current_exe()?)
        .args(["start", "--foreground"])
        .stdin(std::process::Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()?;
    let code = await_start(home, Some(&mut child), "").await;
    Ok(code)
}

/// Waits for the server to answer: the `child` spawned here, or with none any server (a service's may restart first).
async fn await_start(home: &Home, mut child: Option<&mut std::process::Child>, how: &str) -> i32 {
    let deadline = tokio::time::Instant::now() + START_TIMEOUT;
    let log = home.log_file();
    while tokio::time::Instant::now() < deadline {
        if let Some(child) = child.as_deref_mut()
            && let Ok(Some(exit)) = child.try_wait()
        {
            let code = exit.code().map_or("?".into(), |c| c.to_string());
            eprintln!("Cotta failed to start (exit {code}). Last log lines from {}:", log.display());
            eprintln!("{}", log_tail(home, 20));
            return 1;
        }
        if let Some(record) = read_pid(home)
            && child.as_deref().is_none_or(|c| c.id() == record.pid)
            && responds(&record).await
        {
            println!("Cotta started{how} at {} (pid {}).", record.url().unwrap_or_default(), record.pid);
            println!("Logs: {}", log.display());
            return 0;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    eprintln!(
        "Cotta has not answered yet; run `cotta status` later. Last log lines from {}:",
        log.display()
    );
    eprintln!("{}", log_tail(home, 20));
    1
}

async fn wait_for_release(home: &Home) -> bool {
    let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
    while is_locked(home) {
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    true
}

/// `cotta stop`: a clean stop, which the service does not restart.
pub async fn stop(home: &Home) -> i32 {
    if !is_locked(home) {
        println!("Cotta is not running.");
        return 0;
    }
    let Some(record) = read_pid(home) else {
        eprintln!(
            "Cotta holds the lock but has not written {} yet; retry in a moment.",
            home.pid_file().display()
        );
        return 1;
    };
    // SAFETY: signals the pid the running server recorded; one that exited already is ignored (ESRCH).
    unsafe { libc::kill(record.pid as i32, libc::SIGTERM) };
    if !wait_for_release(home).await {
        // Escalate only while the lock is still held by the same recorded server, so a reused pid is never killed.
        if read_pid(home).is_some_and(|r| r.pid == record.pid) {
            // SAFETY: as above.
            unsafe { libc::kill(record.pid as i32, libc::SIGKILL) };
        }
        if !wait_for_release(home).await {
            eprintln!(
                "Cotta (pid {}) did not stop; it still holds {}.",
                record.pid,
                home.lock_file().display()
            );
            return 1;
        }
    }
    println!("Cotta stopped (pid {}).", record.pid);
    0
}

/// `cotta status`: 3 when not running.
pub async fn status(home: &Home) -> i32 {
    if !is_locked(home) {
        println!("Cotta is not running.");
        return 3;
    }
    let Some(record) = read_pid(home) else {
        println!("Cotta is starting.");
        return 0;
    };
    let minutes = crate::auth::now_ms().saturating_sub(record.started_at) / 60_000;
    let state = if responds(&record).await { "running" } else { "starting" };
    println!("Cotta is {state}.");
    println!("  URL:      {}", record.url().unwrap_or_else(|| "(not listening yet)".into()));
    println!("  PID:      {}", record.pid);
    println!("  Uptime:   {}h {}m", minutes / 60, minutes % 60);
    println!("  Home:     {}", home.root.display());
    println!("  Logs:     {}", home.log_file().display());
    0
}

/// `cotta status --json`, for clients that manage this daemon (the app, locally or over SSH): where it listens, who it
/// is, whether it is registered. Always one JSON object; `running` says whether it answers.
pub async fn status_json(home: &Home) -> anyhow::Result<serde_json::Value> {
    let identity = crate::identity::MachineIdentity::load_or_create(home)?;
    let registration = crate::record::read(home).ok().flatten();
    let record = if is_locked(home) { read_pid(home) } else { None };
    let answering = match &record {
        Some(record) => responds(record).await,
        None => false,
    };
    let config = crate::direct::read_config(home);
    let statuses = crate::direct::read_status(home).map(|s| s.listeners).unwrap_or_default();
    let status_of = |name: Option<&str>| statuses.iter().find(|s| s.interface.as_deref() == name);
    let listeners: Vec<_> = config
        .listeners
        .iter()
        .map(|l| {
            let status = status_of(Some(&l.interface));
            json!({
                "interface": l.interface, "address": l.address, "addedAtMs": l.added_at_ms,
                "url": status.and_then(|s| s.url.clone()), "error": status.and_then(|s| s.error.clone()),
            })
        })
        .collect();
    Ok(json!({
        "version": crate::server::version(),
        "running": answering,
        "url": if answering { record.as_ref().and_then(PidRecord::url) } else { None },
        "pid": record.as_ref().map(|r| r.pid),
        "machine": {
            "publicKey": identity.public_key,
            "fingerprint": identity.fingerprint,
            "machineId": registration.as_ref().map(|r| r.machine_id.clone()),
            "cloudUrl": registration.as_ref().map(|r| r.cloud_url.clone()),
            "accountId": registration.as_ref().and_then(|r| r.account_id.clone()),
        },
        "home": home.root,
        "direct": {
            "port": config.port,
            "loopbackUrl": status_of(None).and_then(|s| s.url.clone()),
            "certificateFingerprint": crate::certificate::Certificate::load_or_create(home)?.fingerprint,
            "listeners": listeners,
        },
    }))
}

/// The service manages the installed Cotta only: a development home (`COTTA_HOME`) would replace it.
fn refuse_outside_default(home: &Home, what: &str) -> Option<i32> {
    if home.is_default() {
        return None;
    }
    eprintln!(
        "Unset COTTA_HOME before {what}; it manages only the installed Cotta (~/.cotta), not {}.",
        home.root.display()
    );
    Some(1)
}

/// The command a service runs: the install's launcher when there is one (it survives upgrades), else this binary.
fn service_command() -> Option<Vec<String>> {
    let program = match std::env::var("COTTA_INSTALL_ROOT").ok().filter(|v| !v.is_empty()) {
        Some(root) => std::path::Path::new(&root).join("bin/cotta"),
        None => {
            let exe = std::env::current_exe().ok()?;
            // A build in a source checkout is not an install.
            if exe.components().any(|c| c.as_os_str() == "target") {
                return None;
            }
            exe
        }
    };
    Some(vec![program.to_string_lossy().into_owned(), "start".into(), "--foreground".into()])
}

/// `cotta service install|uninstall|status`.
pub async fn service_command_line(home: &Home, action: &str) -> anyhow::Result<i32> {
    if let Some(code) = refuse_outside_default(home, &format!("`cotta service {action}`")) {
        return Ok(code);
    }
    let platform = service::platform(&user_home(), &service::System);
    match action {
        "status" => return Ok(service::status(&platform, &service::System)),
        "uninstall" => return Ok(service::uninstall(&platform, &service::System)),
        _ => {}
    }
    let Some(command) = service_command() else {
        eprintln!("Install a built Cotta (install.sh) to run it as a service; a source checkout is started with `cotta start`.");
        return Ok(1);
    };
    // The service starts its own server; one started by `cotta start` would hold the lock and make it fail.
    if is_locked(home) && stop(home).await != 0 {
        return Ok(1);
    }
    let environment = match crate::env::read_detected(home) {
        Some(environment) => Some(environment),
        None => {
            let detected = crate::env::detect(home, crate::env::DETECT_TIMEOUT);
            match &detected {
                Some(environment) => println!("Detected the environment of your login shell ({}).", environment.shell),
                None => eprintln!(
                    "Could not read PATH from your login shell; the service uses this shell's PATH. Run `cotta env detect` and reinstall to change it."
                ),
            }
            detected
        }
    };
    let spec = service::ServiceSpec {
        command,
        environment: service::service_environment(environment.as_ref().map(|e| e.path.as_str())),
        log_path: home.log_file(),
    };
    let user = crate::cloud::user().unwrap_or_default();
    Ok(service::install(&spec, &platform, &service::System, &user))
}

/// `cotta uninstall`: stops, removes the service, deletes `~/.cotta` and the `cotta` command.
pub async fn uninstall(home: &Home, yes: bool) -> anyhow::Result<i32> {
    if let Some(code) = refuse_outside_default(home, "uninstalling") {
        return Ok(code);
    }
    if !yes {
        use std::io::{BufRead, IsTerminal, Write};
        if !std::io::stdin().is_terminal() {
            eprintln!("Refusing to uninstall without a terminal. Re-run with --yes to confirm.");
            return Ok(1);
        }
        println!(
            "This stops Cotta, removes its service, deletes {} (database, logs, installed versions) and the cotta command.",
            home.root.display()
        );
        println!("Claude Code transcripts are not touched.");
        print!("Continue? [y/N] ");
        std::io::stdout().flush()?;
        let mut answer = String::new();
        std::io::stdin().lock().read_line(&mut answer)?;
        if !matches!(answer.trim().to_lowercase().as_str(), "y" | "yes") {
            println!("Aborted.");
            return Ok(1);
        }
    }
    if stop(home).await != 0 {
        eprintln!("Left {} in place because Cotta is still running.", home.root.display());
        return Ok(1);
    }
    service::uninstall(&service::platform(&user_home(), &service::System), &service::System);
    let _ = std::fs::remove_dir_all(&home.root);
    println!("Deleted {}.", home.root.display());
    // install.sh put the install under ~/.cotta (now gone) and linked it from ~/.local/bin.
    let link = user_home().join(".local/bin/cotta");
    let _ = std::fs::remove_file(&link);
    println!("Removed {}.", link.display());
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> Home {
        let root = std::env::temp_dir().join(format!("cotta-control-{}", rand::random::<u64>()));
        Home { root }
    }

    #[test]
    fn one_server_per_home() {
        let home = home();
        assert!(!is_locked(&home));
        write_pid(
            &home.clone(),
            &PidRecord {
                pid: 1,
                host: "127.0.0.1".into(),
                port: None,
                started_at: 0,
            },
        )
        .ok();
        let lock = acquire(&home).unwrap().unwrap();
        // Taking the lock clears the last server's record.
        assert!(read_pid(&home).is_none());
        assert!(is_locked(&home));
        assert!(acquire(&home).unwrap().is_none());
        drop(lock);
        assert!(!is_locked(&home));
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[test]
    fn the_pid_record_has_the_ts_daemons_shape() {
        let record: PidRecord = serde_json::from_str(r#"{"pid":7,"host":"127.0.0.1","port":3443,"startedAt":5}"#).unwrap();
        assert_eq!(record.url().as_deref(), Some("https://127.0.0.1:3443"));
    }
}
