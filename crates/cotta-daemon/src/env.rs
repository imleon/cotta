//! The user's own command environment, read from their login + interactive shell (the only mode that reads both profile
//! and rc files) and applied to the daemon. A daemon run by launchd or systemd starts with an almost empty environment:
//! a minimal PATH and none of what the user set up for Claude Code in their shell (proxies, ANTHROPIC_BASE_URL and
//! keys, nvm or conda). It is read on every start and kept in `environment.json` (0600) as the fallback when the shell
//! cannot be read. The file has the TS daemon's shape (version 2), so the switchover keeps it.
use std::collections::BTreeMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::home::{Home, private_dir, write_atomic};

pub const DETECT_TIMEOUT: Duration = Duration::from_secs(15);
/// On start a slow shell must not hold the daemon up for long; the saved environment covers it.
pub const START_DETECT_TIMEOUT: Duration = Duration::from_secs(10);
/// The hidden subcommand the probe runs inside the user's shell to print its environment.
pub const PROBE_COMMAND: &str = "__env-probe";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEnvironment {
    pub version: u8,
    pub shell: String,
    pub path: String,
    /// Every variable worth carrying over (see [`carried_variable`]); the TS daemon's version 1 kept PATH only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    pub detected_at: String,
}

/// Variables the shell itself sets while running (or an rc file sets for its terminal), not the user's setup.
const SHELL_VARIABLES: &[&str] = &[
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "TERM",
    "COLORTERM",
    "COLUMNS",
    "LINES",
    "PS1",
    "PS2",
    "PS3",
    "PS4",
    "PROMPT",
    "RPROMPT",
    "HISTFILE",
];
/// Set by the service for the daemon itself: the shell never overrides them.
const DAEMON_VARIABLES: &[&str] = &["PORT", "HOST", "NODE_ENV"];

/// Whether a variable from the user's shell is part of their setup, to carry into the daemon.
pub fn carried_variable(name: &str) -> bool {
    !SHELL_VARIABLES.contains(&name) && !DAEMON_VARIABLES.contains(&name) && !name.starts_with("COTTA_")
}

/// The shell the user logs in with; launchd and systemd do not always pass `SHELL`.
pub fn user_shell() -> String {
    if let Some(shell) = std::env::var("SHELL").ok().filter(|s| !s.is_empty()) {
        return shell;
    }
    // SAFETY: getpwuid returns null or a pointer to a static record, read at once.
    let shell = unsafe {
        let entry = libc::getpwuid(libc::getuid());
        (!entry.is_null() && !(*entry).pw_shell.is_null())
            .then(|| std::ffi::CStr::from_ptr((*entry).pw_shell).to_string_lossy().into_owned())
    };
    shell
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.into())
}

/// The PATH a login starts from before the profile adds to it, as sshd and login(1) give it.
const LOGIN_PATH: &str = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/// What a login hands the shell, as sshd does: who and where the user is, a system PATH and the locale; nothing of the
/// process running the detection.
fn login_environment(shell: &str) -> Vec<(String, String)> {
    let name = std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .ok()
        .or_else(crate::cloud::user)
        .unwrap_or_default();
    let mut base = vec![
        ("HOME".into(), std::env::var("HOME").unwrap_or_else(|_| "/".into())),
        ("USER".into(), name.clone()),
        ("LOGNAME".into(), name),
        ("SHELL".into(), shell.into()),
        ("PATH".into(), LOGIN_PATH.into()),
    ];
    base.extend(std::env::vars().filter(|(k, _)| k == "LANG" || k.starts_with("LC_")));
    base
}

/// Variables of the user's login session itself, which a login shell inherits rather than sets.
const SESSION_VARIABLES: &[&str] = &["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/// The environment Claude Code (and its shim, and terminals) start with: what a fresh login gives the user, as if
/// they opened a terminal or came in over SSH. That is the login's own variables, the session's, and what their
/// shell's profile and rc files set (the detected environment, PATH included). Nothing of the daemon's process: not
/// its service manager's variables, nor its own (`COTTA_*`); so it is the same whether launchd, systemd or
/// `cotta start` runs the daemon. Without a detected environment, the daemon's PATH stands in for the shell's.
pub fn login_session_environment(detected: Option<&DetectedEnvironment>) -> Vec<(String, String)> {
    let shell = detected.map_or_else(user_shell, |d| d.shell.clone());
    let mut env: BTreeMap<String, String> = login_environment(&shell).into_iter().collect();
    for name in SESSION_VARIABLES {
        if let Some(value) = std::env::var(name).ok().filter(|v| !v.is_empty()) {
            env.insert((*name).into(), value);
        }
    }
    for (name, value) in detected.and_then(|d| d.env.as_ref()).into_iter().flatten() {
        if carried_variable(name) {
            env.insert(name.clone(), value.clone());
        }
    }
    let path = match detected {
        Some(detected) => merge_path(&detected.path, LOGIN_PATH),
        None => std::env::var("PATH").unwrap_or_else(|_| LOGIN_PATH.into()),
    };
    env.insert("PATH".into(), path);
    env.into_iter().collect()
}

/// `cotta __env-probe <a> <b>`: prints this process's environment as base64 JSON between markers assembled from the
/// two arguments, so the marker never appears whole in the command line and cannot occur in the payload.
pub fn print_probe(a: &str, b: &str) {
    let marker = format!("{a}{b}__");
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let payload = base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(&env).unwrap_or_default());
    println!("\n{marker}{payload}{marker}");
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn parse_probe(output: &str, marker: &str) -> Option<BTreeMap<String, String>> {
    let start = output.find(marker)? + marker.len();
    let end = start + output[start..].find(marker)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(&output[start..end]).ok()?;
    let env: BTreeMap<String, String> = serde_json::from_slice(&bytes).ok()?;
    env.contains_key("PATH").then_some(env)
}

/// Runs `shell` as a login + interactive shell from a fresh login's environment and reads its whole environment
/// (printed by this very binary); none when it fails, prints none, or takes longer than `timeout`.
pub fn probe_shell_environment(shell: &str, timeout: Duration) -> Option<BTreeMap<String, String>> {
    use std::os::unix::process::CommandExt;
    let exe = std::env::current_exe().ok()?;
    let nonce = format!("{:018x}", rand::random::<u64>());
    let marker = format!("__COTTA_ENV_{nonce}__");
    let script = format!("{} {PROBE_COMMAND} __COTTA_ENV_ {nonce}", shell_quote(&exe.to_string_lossy()));
    let mut child = Command::new(shell)
        .args(["-l", "-i", "-c", &script])
        .env_clear()
        .envs(login_environment(shell))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // Its own process group, so a timeout ends whatever the rc files started too.
        .process_group(0)
        .spawn()
        .ok()?;
    let pid = child.id() as i32;
    let mut stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    // Read on a thread: what the rc files left running may hold stdout open long after the payload is in.
    std::thread::spawn(move || {
        let mut output = String::new();
        let mut chunk = [0u8; 8192];
        while let Ok(n) = stdout.read(&mut chunk) {
            if n == 0 || output.len() > 4_000_000 {
                break;
            }
            output.push_str(&String::from_utf8_lossy(&chunk[..n]));
            if output.matches("__COTTA_ENV_").count() >= 2 {
                break;
            }
        }
        let _ = sender.send(output);
    });
    let deadline = Instant::now() + timeout;
    let output = receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok();
    // SAFETY: signals the probe's own process group, made for it above.
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    let _ = child.wait();
    parse_probe(&output?, &marker)
}

/// Now, as `2026-01-01T00:00:00.000Z`.
pub fn now_iso() -> String {
    let ms = crate::auth::now_ms();
    let (secs, millis) = ((ms / 1000) as i64, ms % 1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since the epoch (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

pub fn read_detected(home: &Home) -> Option<DetectedEnvironment> {
    serde_json::from_slice(&std::fs::read(home.environment_file()).ok()?).ok()
}

/// Detects the user's environment and saves it; none (and nothing saved) when the shell could not be read.
pub fn detect(home: &Home, timeout: Duration) -> Option<DetectedEnvironment> {
    let shell = user_shell();
    let env = probe_shell_environment(&shell, timeout)?;
    let path = env.get("PATH")?.trim().to_owned();
    if path.is_empty() {
        return None;
    }
    let environment = DetectedEnvironment {
        version: 2,
        shell,
        path,
        env: Some(env.into_iter().filter(|(k, _)| k != "PATH" && carried_variable(k)).collect()),
        detected_at: now_iso(),
    };
    let _ = private_dir(&home.root);
    if let Ok(text) = serde_json::to_string_pretty(&environment) {
        let _ = write_atomic(&home.environment_file(), format!("{text}\n").as_bytes(), 0o600);
    }
    Some(environment)
}

/// The detected PATH first, then any entries of the current PATH it lacks; empty and duplicate entries dropped.
pub fn merge_path(preferred: &str, current: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    preferred
        .split(':')
        .chain(current.split(':'))
        .filter(|e| !e.is_empty() && seen.insert(*e))
        .collect::<Vec<_>>()
        .join(":")
}

/// Applies a detected environment to this process: the user's variables (theirs win, except the daemon's own) and
/// their PATH in front. The cloud client (reqwest) then honours the user's HTTPS_PROXY and NO_PROXY.
///
/// # Safety
/// Changes the process environment: call it before any other thread starts (before the async runtime).
pub unsafe fn apply(environment: &DetectedEnvironment) {
    for (name, value) in environment.env.iter().flatten() {
        if carried_variable(name) {
            // SAFETY: the caller guarantees no other thread runs.
            unsafe { std::env::set_var(name, value) };
        }
    }
    let path = merge_path(&environment.path, &std::env::var("PATH").unwrap_or_default());
    // SAFETY: as above.
    unsafe { std::env::set_var("PATH", path) };
}

/// The first executable `name` on `path`'s absolute entries.
pub fn find_on_path(name: &str, path: &str) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    path.split(':').filter(|d| d.starts_with('/')).find_map(|directory| {
        let candidate = std::path::Path::new(directory).join(name);
        let meta = std::fs::metadata(&candidate).ok()?;
        (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then(|| candidate.to_string_lossy().into_owned())
    })
}

fn report(home: &Home, environment: &DetectedEnvironment) {
    println!("Shell:  {}", environment.shell);
    println!("PATH:   {}", environment.path);
    for tool in ["claude", "node"] {
        let found = find_on_path(tool, &environment.path).unwrap_or_else(|| "not found".into());
        println!("{:<8}{found}", format!("{tool}:"));
    }
    // Names only: values may be keys or tokens.
    let names: Vec<&String> = environment.env.iter().flat_map(|e| e.keys()).collect();
    let carried = if names.is_empty() {
        "PATH only".to_owned()
    } else {
        format!(
            "{} carried over ({})",
            names.len(),
            names.iter().map(|n| n.as_str()).collect::<Vec<_>>().join(", ")
        )
    };
    println!("Variables: {carried}");
    println!("Saved:  {} ({})", home.environment_file().display(), environment.detected_at);
}

/// `cotta env [detect|show]`.
pub fn command(home: &Home, action: &str) -> i32 {
    if action == "detect" {
        let Some(environment) = detect(home, DETECT_TIMEOUT) else {
            eprintln!(
                "Could not read the environment of {} (login + interactive). Check that it starts without waiting for input.",
                user_shell()
            );
            return 1;
        };
        report(home, &environment);
        if find_on_path("claude", &environment.path).is_none() {
            eprintln!("Claude Code was not found on this PATH. Install it, then run `cotta env detect` again (or Recheck in Settings).");
        }
        println!("A running server picks this up on its next start, or right away with Recheck in Settings.");
        return 0;
    }
    match read_detected(home) {
        Some(environment) => report(home, &environment),
        None => println!("No environment detected yet; the server uses the PATH it was started with. Run `cotta env detect`."),
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn carries_the_users_setup_only() {
        assert!(carried_variable("HTTPS_PROXY"));
        assert!(carried_variable("ANTHROPIC_BASE_URL"));
        assert!(!carried_variable("PWD"));
        assert!(!carried_variable("COTTA_HOME"));
        assert!(!carried_variable("PORT"));
    }

    #[test]
    fn merges_paths_preferring_the_detected_one() {
        assert_eq!(merge_path("/a:/b", "/b:/c::/a"), "/a:/b:/c");
    }

    #[test]
    fn finds_the_payload_between_the_markers() {
        let env = BTreeMap::from([("PATH".to_owned(), "/x".to_owned())]);
        let payload = base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(&env).unwrap());
        let marker = "__COTTA_ENV_ab__";
        let output = format!("motd\n{marker}{payload}{marker}\nbye");
        assert_eq!(parse_probe(&output, marker), Some(env));
        assert_eq!(parse_probe("no payload", marker), None);
    }

    #[test]
    fn reads_the_ts_daemons_file() {
        let text = r#"{"version":2,"shell":"/bin/zsh","path":"/usr/bin","env":{"HTTPS_PROXY":"http://p:1"},"detectedAt":"2026-01-01T00:00:00.000Z"}"#;
        let environment: DetectedEnvironment = serde_json::from_str(text).unwrap();
        assert_eq!(environment.env.unwrap()["HTTPS_PROXY"], "http://p:1");
        assert_eq!(now_iso().len(), "2026-01-01T00:00:00.000Z".len());
    }
}
