//! Updating this machine (`machine/update`, and the account's requests in heartbeat replies): the daemon runs the same
//! install.sh a user would, detached, so it outlives the restart it ends with. It adds no power an app of the account
//! lacks (it can already run any command through Claude Code), and only installs official GitHub releases.
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a started update keeps others out: as long as the app waits for one (a failed one must not block forever).
const IN_PROGRESS: Duration = Duration::from_secs(5 * 60);
const LOG_LINES: usize = 30;

/// `major.minor.patch`, with an optional prerelease of dot-separated alphanumerics (as `0.3.0-alpha.25`).
pub fn is_release_version(version: &str) -> bool {
    let (core, pre) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && pre.is_none_or(|pre| {
            pre.split('.')
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
}

/// Orders release versions as semver does (a prerelease before its release; numeric identifiers as numbers).
pub fn compare(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let parse = |v: &str| {
        let (core, pre) = match v.split_once('-') {
            Some((core, pre)) => (core.to_owned(), Some(pre.to_owned())),
            None => (v.to_owned(), None),
        };
        let core: Vec<u64> = core.split('.').map(|p| p.parse().unwrap_or(0)).collect();
        (core, pre)
    };
    let ((left_core, left_pre), (right_core, right_pre)) = (parse(left), parse(right));
    let core = left_core.cmp(&right_core);
    if core != Ordering::Equal {
        return core;
    }
    match (left_pre, right_pre) {
        (None, None) => Ordering::Equal,
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (Some(left), Some(right)) => {
            let (left, right): (Vec<&str>, Vec<&str>) = (left.split('.').collect(), right.split('.').collect());
            for index in 0..left.len().max(right.len()) {
                let (Some(x), Some(y)) = (left.get(index), right.get(index)) else {
                    return left.len().cmp(&right.len());
                };
                let order = match (x.parse::<u64>(), y.parse::<u64>()) {
                    (Ok(x), Ok(y)) => x.cmp(&y),
                    _ => x.cmp(y),
                };
                if order != Ordering::Equal {
                    return order;
                }
            }
            Ordering::Equal
        }
    }
}

/// The shell script that installs `version` from GitHub Releases (with curl or wget) and starts it. Under a service
/// the installer reinstalls and restarts it; a daemon started with `cotta start` restarts itself on the new version.
pub fn script(version: &str, service: bool, cotta: &Path) -> String {
    let url = format!("https://github.com/imleon/cotta/releases/download/v{version}/install.sh");
    let mut lines = vec![
        "set -e".to_owned(),
        format!("echo \"Updating Cotta to {version} ($(date))\""),
        format!(
            "script=$(curl -fsSL {url} 2>/dev/null || wget -qO- {url}) || {{ echo \"Could not download {url} with curl or wget.\" >&2; exit 1; }}"
        ),
        format!(
            "printf '%s\\n' \"$script\" | sh -s -- --version {version}{}",
            if service { "" } else { " --no-service" }
        ),
    ];
    if !service {
        lines.push(format!("'{}' restart", cotta.to_string_lossy().replace('\'', "'\\''")));
    }
    lines.push("echo \"Update finished.\"".into());
    lines.join("\n")
}

/// Whether this daemon runs as the login service: systemd sets `INVOCATION_ID` for a unit's processes; launchd names
/// the job in `XPC_SERVICE_NAME`.
fn runs_as_service() -> bool {
    std::env::var_os("INVOCATION_ID").is_some() || std::env::var("XPC_SERVICE_NAME").is_ok_and(|v| v == crate::service::LAUNCH_AGENT_LABEL)
}

pub struct Updater {
    home: PathBuf,
    /// An installed build (under `<home>/versions/`), which can update itself; a source build cannot.
    installed: bool,
    started: Mutex<Option<Instant>>,
    /// The account's requests already acted on: a heartbeat reply repeats one until the machine runs that version.
    handled: Mutex<Vec<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateRefusal {
    NotInstalled,
    InProgress,
    /// The installer could not be started.
    Failed,
}

impl UpdateRefusal {
    pub fn code(&self) -> &'static str {
        match self {
            UpdateRefusal::NotInstalled => "not_an_installed_build",
            UpdateRefusal::InProgress => "update_in_progress",
            UpdateRefusal::Failed => "update_failed",
        }
    }
}

impl Updater {
    pub fn new(home: &Path) -> Updater {
        let versions = home.join("versions").canonicalize().ok();
        let exe = std::env::current_exe().and_then(|e| e.canonicalize()).ok();
        let installed = matches!((&versions, &exe), (Some(versions), Some(exe)) if exe.starts_with(versions));
        Updater {
            home: home.to_owned(),
            installed,
            started: Mutex::default(),
            handled: Mutex::default(),
        }
    }

    pub fn installed(&self) -> bool {
        self.installed
    }

    fn log_path(&self) -> PathBuf {
        self.home.join("update.log")
    }

    /// An update started here runs until this daemon restarts on the new version (or the limit passes).
    pub fn in_progress(&self) -> bool {
        self.started.lock().unwrap().is_some_and(|at| at.elapsed() < IN_PROGRESS)
    }

    /// Starts installing `version` (a release version: the caller checks).
    pub fn start(&self, version: &str) -> Result<(), UpdateRefusal> {
        if !self.installed {
            return Err(UpdateRefusal::NotInstalled);
        }
        let mut started = self.started.lock().unwrap();
        if started.is_some_and(|at| at.elapsed() < IN_PROGRESS) {
            return Err(UpdateRefusal::InProgress);
        }
        let script = script(version, runs_as_service(), &self.home.join("current/bin/cotta"));
        if let Err(failure) = spawn_detached(&script, &self.log_path()) {
            eprintln!("Could not start the update to {version}: {failure}");
            return Err(UpdateRefusal::Failed);
        }
        *started = Some(Instant::now());
        Ok(())
    }

    /// The last lines of the last update's log, if there was one.
    pub fn log(&self) -> Option<String> {
        let text = std::fs::read_to_string(self.log_path()).ok()?;
        let lines: Vec<&str> = text.split('\n').collect();
        Some(lines[lines.len().saturating_sub(LOG_LINES)..].join("\n"))
    }

    /// Acts on the account's request to run `version`: once each, and only when it is newer than this one.
    pub fn requested(&self, version: &str, current: &str) {
        {
            let mut handled = self.handled.lock().unwrap();
            if handled.iter().any(|v| v == version) {
                return;
            }
            handled.push(version.to_owned());
        }
        if !is_release_version(version) || compare(current, version).is_ge() {
            return;
        }
        match self.start(version) {
            Ok(()) => println!("Updating to {version}, as the account asked."),
            Err(refusal) => println!("Could not update to {version} as the account asked ({}).", refusal.code()),
        }
    }
}

/// Runs `script` in a session of its own with no pipes back to this process, so stopping the daemon does not stop
/// the installer. Under systemd, restarting the unit stops every process in its control group: the installer moves
/// to a scope of its own first, where systemd-run can make one.
fn spawn_detached(script: &str, log: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let out = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(log)?;
    let outer = [
        "if [ -n \"$INVOCATION_ID\" ] && command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet true >/dev/null 2>&1; then",
        "  exec systemd-run --user --scope --quiet /bin/sh -c \"$COTTA_UPDATE_SCRIPT\"",
        "fi",
        "exec /bin/sh -c \"$COTTA_UPDATE_SCRIPT\"",
    ]
    .join("\n");
    let mut command = std::process::Command::new("/bin/sh");
    command
        .args(["-c", &outer])
        .env("COTTA_UPDATE_SCRIPT", script)
        .stdin(std::process::Stdio::null())
        .stdout(out.try_clone()?)
        .stderr(out);
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering;

    use super::*;

    #[test]
    fn release_versions_and_their_order() {
        assert!(is_release_version("0.3.0"));
        assert!(is_release_version("0.3.0-alpha.25"));
        assert!(!is_release_version("0.3"));
        assert!(!is_release_version("0.3.0; rm -rf ~"));
        assert!(!is_release_version("0.3.0-"));
        assert_eq!(compare("0.3.0-alpha.9", "0.3.0-alpha.25"), Ordering::Less);
        assert_eq!(compare("0.3.0-alpha.25", "0.3.0"), Ordering::Less);
        assert_eq!(compare("0.3.1", "0.3.0"), Ordering::Greater);
        assert_eq!(compare("0.3.0-alpha", "0.3.0-alpha.1"), Ordering::Less);
        assert_eq!(compare("0.3.0", "0.3.0"), Ordering::Equal);
    }

    #[test]
    fn the_script_installs_the_release() {
        let service = script("0.3.0", true, Path::new("/h/.cotta/current/bin/cotta"));
        assert!(service.contains("releases/download/v0.3.0/install.sh"));
        assert!(service.contains("sh -s -- --version 0.3.0\n"));
        assert!(!service.contains("restart"));
        let background = script("0.3.0", false, Path::new("/h/it's/cotta"));
        assert!(background.contains("--version 0.3.0 --no-service"));
        assert!(background.contains("'/h/it'\\''s/cotta' restart"));
    }

    #[test]
    fn a_source_build_does_not_update() {
        let dir = std::env::temp_dir().join(format!("cotta-update-{}", rand::random::<u64>()));
        std::fs::create_dir_all(dir.join("versions")).unwrap();
        let updater = Updater::new(&dir);
        assert!(!updater.installed());
        assert_eq!(updater.start("0.3.0"), Err(UpdateRefusal::NotInstalled));
        assert!(!updater.in_progress());
        assert_eq!(updater.log(), None);
        let _ = std::fs::remove_dir_all(dir);
    }
}
