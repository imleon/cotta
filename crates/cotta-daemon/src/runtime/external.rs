//! Sessions open in a Claude Code outside Cotta (a terminal, a background agent). Every running Claude Code keeps
//! `~/.claude/sessions/<pid>.json`: its session, its status (busy, waiting, idle) and its kind. Those of live processes
//! other than Cotta's own name the sessions held outside; the directory is watched, and looked at again every so often
//! for processes that died without removing their file.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

/// How often the files are read again whatever happens (a process killed leaves its file behind).
pub const RESCAN_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExternalStatus {
    Idle,
    Busy,
    Waiting,
}

/// A session a Claude Code outside Cotta has open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalSession {
    pub pid: u32,
    pub status: ExternalStatus,
    /// A background agent (`bg`, `daemon`, `daemon-worker`): working whatever its status says.
    pub background: bool,
}

impl ExternalSession {
    /// Working now: Cotta must not run the session alongside it.
    pub fn active(&self) -> bool {
        self.status != ExternalStatus::Idle || self.background
    }
}

/// A session whose holder outside Cotta came, went or changed, with what holds it now.
pub type Change = (String, Option<ExternalSession>);

/// `~/.claude/sessions`, beside Claude Code's projects.
pub fn sessions_dir(projects_dir: &Path) -> PathBuf {
    projects_dir
        .parent()
        .map_or_else(|| projects_dir.join("../sessions"), |config| config.join("sessions"))
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// The sessions held outside Cotta, by session id: from the files of live processes not in `own` (Cotta's Claude
/// Codes). When several hold one session, the most recently updated says.
pub fn scan(dir: &Path, own: &HashSet<u32>) -> HashMap<String, ExternalSession> {
    let mut found: HashMap<String, (u64, ExternalSession)> = HashMap::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return HashMap::new();
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name
            .to_str()
            .and_then(|n| n.strip_suffix(".json"))
            .and_then(|n| n.parse::<u32>().ok())
        else {
            continue;
        };
        if pid <= 1 || own.contains(&pid) || !alive(pid) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Some(payload) = std::fs::read(entry.path())
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        else {
            continue;
        };
        let Some(session_id) = payload["sessionId"].as_str() else {
            continue;
        };
        let status = match payload["status"].as_str() {
            Some("busy") => ExternalStatus::Busy,
            Some("waiting") => ExternalStatus::Waiting,
            _ => ExternalStatus::Idle,
        };
        let background = matches!(payload["kind"].as_str(), Some("bg" | "daemon" | "daemon-worker"));
        let updated = payload["statusUpdatedAt"].as_u64().or(payload["updatedAt"].as_u64()).unwrap_or(0);
        let session = ExternalSession { pid, status, background };
        match found.get(session_id) {
            Some((at, _)) if *at > updated => {}
            _ => {
                found.insert(session_id.to_owned(), (updated, session));
            }
        }
    }
    found.into_iter().map(|(id, (_, session))| (id, session)).collect()
}

/// What changed between two scans: each session whose holder came, went or changed, with what holds it now.
pub fn changes(before: &HashMap<String, ExternalSession>, after: &HashMap<String, ExternalSession>) -> Vec<Change> {
    let mut changed: Vec<Change> = after
        .iter()
        .filter(|(id, session)| before.get(*id) != Some(session))
        .map(|(id, session)| (id.clone(), Some(session.clone())))
        .collect();
    changed.extend(before.keys().filter(|id| !after.contains_key(*id)).map(|id| (id.clone(), None)));
    changed
}

/// Watches the directory and tells `on_change` each change (with the pids of Cotta's own Claude Codes from `own`).
/// The watcher is returned to be kept: dropping it stops the watch (the periodic rescan goes on).
pub fn watch(
    dir: PathBuf,
    own: Arc<dyn Fn() -> HashSet<u32> + Send + Sync>,
    on_change: Arc<dyn Fn(Vec<Change>) + Send + Sync>,
) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher;
    // A machine without Claude Code yet has none: made, as Claude Code would, so its sessions are seen once it runs.
    let _ = std::fs::create_dir_all(&dir);
    let wake = Arc::new(tokio::sync::Notify::new());
    let woken = wake.clone();
    let watcher = notify::recommended_watcher(move |_: notify::Result<notify::Event>| woken.notify_one())
        .and_then(|mut w| w.watch(&dir, notify::RecursiveMode::NonRecursive).map(|()| w))
        .map_err(|e| eprintln!("Not watching {}: {e}", dir.display()))
        .ok();
    let known = Mutex::new(HashMap::new());
    tokio::spawn(async move {
        loop {
            let scanned = {
                let (dir, own) = (dir.clone(), own());
                tokio::task::spawn_blocking(move || scan(&dir, &own)).await.unwrap_or_default()
            };
            let changed = {
                let mut known = known.lock().unwrap();
                let changed = changes(&known, &scanned);
                *known = scanned;
                changed
            };
            if !changed.is_empty() {
                on_change(changed);
            }
            tokio::select! {
                _ = wake.notified() => tokio::time::sleep(Duration::from_millis(100)).await,
                _ = tokio::time::sleep(RESCAN_INTERVAL) => {}
            }
        }
    });
    watcher
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_sessions_held_by_live_processes_other_than_cottas() {
        let dir = std::env::temp_dir().join(format!("cotta-external-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let me = std::process::id();
        let parent = std::os::unix::process::parent_id();
        let write = |pid: u32, body: serde_json::Value| std::fs::write(dir.join(format!("{pid}.json")), body.to_string()).unwrap();
        write(
            me,
            serde_json::json!({ "pid": me, "sessionId": "s1", "status": "busy", "kind": "interactive" }),
        );
        write(
            parent,
            serde_json::json!({ "pid": parent, "sessionId": "s2", "status": "idle", "kind": "bg" }),
        );
        // A process that is gone, and a file that is not a session's.
        write(999_999, serde_json::json!({ "pid": 999_999, "sessionId": "s3", "status": "busy" }));
        std::fs::write(dir.join("x.json"), "{}").unwrap();

        let found = scan(&dir, &HashSet::new());
        assert_eq!(found.len(), 2);
        assert_eq!(found["s1"].status, ExternalStatus::Busy);
        assert!(found["s2"].active(), "a background agent works whatever its status");
        // Cotta's own are not outside.
        let found_without_own = scan(&dir, &HashSet::from([me]));
        assert!(!found_without_own.contains_key("s1"));

        let changed = changes(&found, &found_without_own);
        assert_eq!(changed, vec![("s1".to_owned(), None)]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
