//! Runtime records: for each session whose Claude Code runs under a shim, what a daemon started later needs to take it
//! over: where the shim listens, and what only the daemon knew (the turn in progress, background tasks, options, turn
//! ids answered). What Claude Code says is not here: the shim replays every line not acknowledged, an unanswered
//! permission request included. One file per session, written before the lines that changed it are acknowledged.
use std::path::{Path, PathBuf};

use cotta_protocol::sessions::{BackgroundTask, TurnOptions};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRecord {
    pub session_id: String,
    pub cwd: PathBuf,
    pub socket: PathBuf,
    pub pid: Option<u32>,
    pub active_turn_id: Option<String>,
    pub background_tasks: Vec<BackgroundTask>,
    /// The session's options, and what its Claude Code was told.
    pub turn_options: TurnOptions,
    pub applied: TurnOptions,
    pub accepted: Vec<String>,
}

pub struct Records {
    dir: PathBuf,
}

impl Records {
    pub fn new(dir: PathBuf) -> Records {
        Records { dir }
    }

    fn path(&self, session_id: &str) -> PathBuf {
        self.dir.join(format!("{session_id}.json"))
    }

    pub fn save(&self, record: &RuntimeRecord) {
        let saved = crate::home::private_dir(&self.dir).and_then(|()| {
            let bytes = serde_json::to_vec(record).map_err(std::io::Error::other)?;
            crate::home::write_atomic(&self.path(&record.session_id), &bytes, 0o600)
        });
        if let Err(failure) = saved {
            eprintln!("Saving the runtime of {}: {failure}", record.session_id);
        }
    }

    /// Forgets the session's record, if it still names `socket` (a newer runtime may have replaced it).
    pub fn delete(&self, session_id: &str, socket: &Path) {
        let path = self.path(session_id);
        let current = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<RuntimeRecord>(&b).ok());
        if current.is_none_or(|r| r.socket == socket) {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Every record; unreadable ones are dropped.
    pub fn list(&self) -> Vec<RuntimeRecord> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(
                |e| match std::fs::read(e.path()).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
                    Some(record) => Some(record),
                    None => {
                        let _ = std::fs::remove_file(e.path());
                        None
                    }
                },
            )
            .collect()
    }
}
