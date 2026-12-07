//! Sessions for the API: finding a session's transcript, its timeline a page at a time (from its follower when an app
//! watches it, else from the offset index), and its events.
use std::path::PathBuf;
use std::sync::Arc;

use cotta_protocol::timeline::Turn;

use super::index::{self, Index};
use super::live::{Follower, Live};

/// Where Claude Code keeps its transcripts: `CLAUDE_CONFIG_DIR`, else `~/.claude`; one folder per project under
/// `projects/`.
pub fn claude_projects_dir() -> PathBuf {
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".claude"));
    config.join("projects")
}

/// A session id names a file: only the characters Claude Code uses (a UUID), never a path.
pub fn valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A page of the timeline and the `seq` to follow it from.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePage {
    pub turns: Vec<Turn>,
    /// For `?before=`: the page before this one; none at the start of the session.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    /// For the events' `Last-Event-ID`: what this page already shows.
    pub seq: String,
}

pub struct History {
    projects: PathBuf,
    index: Index,
    pub live: Arc<Live>,
}

/// Turns of a page held in memory.
fn page_of(turns: &[Turn], before: Option<&str>, limit: usize) -> Option<(Vec<Turn>, Option<String>)> {
    let ids: Vec<&str> = turns.iter().map(|t| t.meta.turn_id.as_str()).collect();
    let (start, end) = index::page_bounds(&ids, before, limit)?;
    Some((turns[start..end].to_vec(), (start > 0).then(|| turns[start].meta.turn_id.clone())))
}

impl History {
    pub fn open(home: &crate::home::Home, projects: PathBuf) -> anyhow::Result<History> {
        crate::home::private_dir(&home.root)?;
        Ok(History {
            projects,
            index: Index::open(&home.root.join("history.sqlite"))?,
            live: Arc::new(Live::default()),
        })
    }

    /// The transcript of a session, in whichever project folder it is.
    pub fn transcript(&self, session_id: &str) -> Option<PathBuf> {
        if !valid_session_id(session_id) {
            return None;
        }
        let name = format!("{session_id}.jsonl");
        std::fs::read_dir(&self.projects)
            .ok()?
            .flatten()
            .map(|project| project.path().join(&name))
            .find(|path| path.is_file())
    }

    /// One page of a session's timeline, newest turns last; None when there is no such session (or turn `before`).
    pub fn timeline(&self, session_id: &str, before: Option<&str>, limit: usize) -> anyhow::Result<Option<TimelinePage>> {
        if let Some(follower) = self.live.get(session_id) {
            let follower = follower.lock().unwrap();
            return Ok(page_of(follower.turns(), before, limit).map(|(turns, before)| TimelinePage {
                turns,
                before,
                seq: follower.seq(),
            }));
        }
        let Some(path) = self.transcript(session_id) else { return Ok(None) };
        let entry = self.index.entry(session_id, &path)?;
        Ok(entry.page(before, limit, false)?.map(|page| TimelinePage {
            turns: page.turns,
            before: page.before,
            seq: format!("o{}", entry.consumed),
        }))
    }

    /// The session's follower, for its events; None when there is no such session.
    pub fn follow(&self, session_id: &str) -> anyhow::Result<Option<Arc<std::sync::Mutex<Follower>>>> {
        if let Some(follower) = self.live.get(session_id) {
            return Ok(Some(follower));
        }
        let Some(path) = self.transcript(session_id) else { return Ok(None) };
        Ok(Some(self.live.follow(session_id, path)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_ids_are_never_paths() {
        assert!(valid_session_id("9596c60a-7ca7-4fc0-b9b3-9a49f13d1046"));
        assert!(!valid_session_id("../x"));
        assert!(!valid_session_id(""));
    }
}
