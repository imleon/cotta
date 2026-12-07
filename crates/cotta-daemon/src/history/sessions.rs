//! Sessions for the API: the projects and their sessions, finding a session's transcript, its timeline a page at a time
//! (from its follower when an app watches it, else from the offset index), and its events.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use cotta_protocol::sessions::{List, ProjectSummary, SessionActivity, SessionOwner, SessionPhase, SessionSummary};
use cotta_protocol::timeline::{FullToolResult, Turn};

use super::index::{self, Index};
use super::live::{Follower, Live};
use super::projects::{self, Place};

/// A session in the catalog, with its project's directory.
#[derive(Clone, Debug)]
pub struct Listed {
    pub project: PathBuf,
    pub session: SessionSummary,
}

#[derive(Debug)]
pub enum ListError {
    ProjectNotFound,
    InvalidCursor,
    Failed(anyhow::Error),
}

impl From<anyhow::Error> for ListError {
    fn from(error: anyhow::Error) -> ListError {
        ListError::Failed(error)
    }
}

/// A keyset page of a list kept newest first: the items after `cursor` (`<ms>:<id>`, from the item before them).
pub fn paginate<T>(mut items: Vec<T>, key: impl Fn(&T) -> (u64, String), cursor: Option<&str>, limit: usize) -> Result<List<T>, ListError> {
    items.sort_by_key(|item| std::cmp::Reverse(key(item)));
    let start = match cursor {
        None => 0,
        Some(cursor) => {
            let (ms, id) = cursor.split_once(':').ok_or(ListError::InvalidCursor)?;
            let after = (ms.parse::<u64>().map_err(|_| ListError::InvalidCursor)?, id.to_owned());
            items.iter().position(|item| key(item) < after).unwrap_or(items.len())
        }
    };
    let mut page: Vec<T> = items.into_iter().skip(start).take(limit + 1).collect();
    let next_cursor = (page.len() > limit).then(|| {
        page.truncate(limit);
        let (ms, id) = key(page.last().unwrap());
        format!("{ms}:{id}")
    });
    Ok(List { items: page, next_cursor })
}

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
    /// Kept for as long as the history: dropping it stops the watch.
    _watcher: Option<notify::RecommendedWatcher>,
    /// Each session's project, as last found (a session never changes project).
    project_ids: Mutex<HashMap<String, String>>,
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
        let live = Arc::new(Live::default());
        Ok(History {
            _watcher: super::watch::start(&projects, live.clone()),
            projects,
            index: Index::open(&home.root.join("history.sqlite"))?,
            live,
            project_ids: Mutex::default(),
        })
    }

    /// The project a session belongs to (see [`Self::catalog`]); None when its transcript is not there.
    pub fn project_of(&self, session_id: &str) -> anyhow::Result<Option<String>> {
        let Some(path) = self.transcript(session_id).filter(|p| p.is_file()) else {
            return Ok(None);
        };
        if let Some(known) = self.project_ids.lock().unwrap().get(session_id) {
            return Ok(Some(known.clone()));
        }
        let summary = self.index.summary(session_id, &path)?;
        let project = match &summary.cwd {
            Some(cwd) => projects::place(Path::new(cwd)).project,
            None => PathBuf::from(path.parent().and_then(|p| p.file_name()).unwrap_or_default()),
        };
        let id = projects::project_id(&project);
        // Only once a line says where it works: the first lines of a new transcript may not.
        if summary.cwd.is_some() {
            self.project_ids.lock().unwrap().insert(session_id.to_owned(), id.clone());
        }
        Ok(Some(id))
    }

    /// The project a session was last found in, forgotten here: for a session that is gone.
    pub fn forget(&self, session_id: &str) -> Option<String> {
        self.project_ids.lock().unwrap().remove(session_id)
    }

    /// Every session with a turn, with its list fields, indexing what changed; the index forgets the sessions whose
    /// transcripts are gone.
    pub fn catalog(&self) -> anyhow::Result<Vec<Listed>> {
        let mut listed = Vec::new();
        let mut seen = HashSet::new();
        let mut places: HashMap<String, Place> = HashMap::new();
        let Ok(folders) = std::fs::read_dir(&self.projects) else {
            return Ok(listed);
        };
        for folder in folders.flatten() {
            let Ok(files) = std::fs::read_dir(folder.path()) else { continue };
            for file in files.flatten() {
                let path = file.path();
                let Some(id) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".jsonl")) else {
                    continue;
                };
                if !valid_session_id(id) || !path.is_file() || !seen.insert(id.to_owned()) {
                    continue;
                }
                let summary = match self.index.summary(id, &path) {
                    Ok(summary) => summary,
                    Err(failure) => {
                        eprintln!("Indexing {}: {failure:#}", path.display());
                        continue;
                    }
                };
                if summary.turn_count == 0 {
                    continue;
                }
                // Without a directory (no line says), the session stays in Claude Code's folder.
                let place = match &summary.cwd {
                    Some(cwd) => places.entry(cwd.clone()).or_insert_with(|| projects::place(Path::new(cwd))).clone(),
                    None => Place {
                        project: PathBuf::from(folder.file_name()),
                        worktree: None,
                        branch: None,
                    },
                };
                if summary.cwd.is_some() {
                    self.project_ids
                        .lock()
                        .unwrap()
                        .insert(id.to_owned(), projects::project_id(&place.project));
                }
                listed.push(Listed {
                    session: SessionSummary {
                        session_id: id.to_owned(),
                        project_id: projects::project_id(&place.project),
                        title: summary.title,
                        entrypoint: summary.entrypoint,
                        cwd: summary.cwd,
                        last_activity_ms: summary.last_activity_ms,
                        last_prompt: summary.last_prompt,
                        turn_count: summary.turn_count,
                        activity: match self.live.state(id) {
                            state if state.owner == Some(SessionOwner::External) => SessionActivity::External,
                            state if state.phase == SessionPhase::Busy => SessionActivity::Running,
                            state if state.phase == SessionPhase::Waiting => SessionActivity::Waiting,
                            _ if summary.last_turn_failed => SessionActivity::Failed,
                            _ => SessionActivity::Idle,
                        },
                        worktree: place.worktree,
                        branch: place.branch,
                        model: summary.model,
                        usage: summary.usage,
                    },
                    project: place.project,
                });
            }
        }
        self.index.retain(&seen)?;
        Ok(listed)
    }

    /// The projects, most recently active first.
    pub fn projects(&self, cursor: Option<&str>, limit: usize) -> Result<List<ProjectSummary>, ListError> {
        let mut projects: HashMap<String, ProjectSummary> = HashMap::new();
        for Listed { project, session } in self.catalog()? {
            let entry = projects.entry(session.project_id.clone()).or_insert_with(|| ProjectSummary {
                project_id: session.project_id.clone(),
                name: project
                    .file_name()
                    .map_or_else(|| project.to_string_lossy(), |n| n.to_string_lossy())
                    .into_owned(),
                path: project.to_string_lossy().into_owned(),
                last_activity_ms: None,
                session_count: 0,
            });
            entry.session_count += 1;
            entry.last_activity_ms = entry.last_activity_ms.max(session.last_activity_ms);
        }
        let items = projects.into_values().collect();
        paginate(items, |p| (p.last_activity_ms.unwrap_or(0), p.project_id.clone()), cursor, limit)
    }

    /// A project's directory, from the sessions in it.
    pub fn project_path(&self, project_id: &str) -> anyhow::Result<Option<PathBuf>> {
        Ok(self
            .catalog()?
            .into_iter()
            .find(|l| l.session.project_id == project_id)
            .map(|l| l.project))
    }

    /// The directory a session works in (where it started).
    pub fn cwd(&self, session_id: &str) -> anyhow::Result<Option<PathBuf>> {
        let Some(path) = self.transcript(session_id).filter(|p| p.is_file()) else {
            return Ok(None);
        };
        Ok(self.index.summary(session_id, &path)?.cwd.map(PathBuf::from))
    }

    /// A project's sessions, most recently active first.
    pub fn sessions(&self, project_id: &str, cursor: Option<&str>, limit: usize) -> Result<List<SessionSummary>, ListError> {
        let sessions: Vec<SessionSummary> = self
            .catalog()?
            .into_iter()
            .map(|l| l.session)
            .filter(|s| s.project_id == project_id)
            .collect();
        if sessions.is_empty() {
            return Err(ListError::ProjectNotFound);
        }
        paginate(sessions, |s| (s.last_activity_ms.unwrap_or(0), s.session_id.clone()), cursor, limit)
    }

    /// The transcript of a session, in whichever project folder it is; for one Cotta started, where it will be until
    /// Claude Code writes it.
    pub fn transcript(&self, session_id: &str) -> Option<PathBuf> {
        if !valid_session_id(session_id) {
            return None;
        }
        let name = format!("{session_id}.jsonl");
        std::fs::read_dir(&self.projects)
            .ok()
            .and_then(|folders| {
                folders
                    .flatten()
                    .map(|project| project.path().join(&name))
                    .find(|path| path.is_file())
            })
            .or_else(|| self.live.path(session_id))
    }

    /// One page of a session's timeline, newest turns last; None when there is no such session (or turn `before`).
    pub fn timeline(&self, session_id: &str, before: Option<&str>, limit: usize) -> anyhow::Result<Option<TimelinePage>> {
        let follower = match self.live.get(session_id) {
            Some(follower) => Some(follower),
            // A session Cotta started, not written yet: its follower has it as it comes.
            None if self.transcript(session_id).is_some_and(|p| !p.is_file()) => self.follow(session_id)?,
            None => None,
        };
        if let Some(follower) = follower {
            let follower = follower.lock().unwrap();
            let Some((mut turns, before)) = page_of(follower.turns(), before, limit) else {
                return Ok(None);
            };
            // The block being streamed, which the transcript does not have yet.
            if let Some((turn_id, block)) = follower.streaming()
                && let Some(turn) = turns.iter_mut().find(|t| &t.meta.turn_id == turn_id)
                && !turn.blocks.iter().any(|b| b.id == block.id)
            {
                turn.blocks.push(block.clone());
            }
            return Ok(Some(TimelinePage {
                turns,
                before,
                seq: follower.seq(),
            }));
        }
        let Some(path) = self.transcript(session_id) else { return Ok(None) };
        let entry = self.index.entry(session_id, &path)?;
        Ok(entry.page(before, limit, self.live.running(session_id))?.map(|page| TimelinePage {
            turns: page.turns,
            before: page.before,
            seq: format!("o{}", entry.consumed),
        }))
    }

    /// The whole result of a tool call: None when there is no such session, Some(None) when the turn, the call or
    /// its result is not there.
    pub fn result(&self, session_id: &str, turn_id: &str, block_id: &str) -> anyhow::Result<Option<Option<FullToolResult>>> {
        let Some(path) = self.transcript(session_id) else {
            return Ok(None);
        };
        Ok(Some(self.index.entry(session_id, &path)?.result(turn_id, block_id)?))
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

    #[test]
    fn pages_newest_first_from_a_cursor() {
        let items = vec![(5, "a"), (9, "b"), (5, "c"), (1, "d")];
        let key = |item: &(u64, &str)| (item.0, item.1.to_owned());
        let first = paginate(items.clone(), key, None, 2).unwrap();
        assert_eq!(first.items, [(9, "b"), (5, "c")]);
        assert_eq!(first.next_cursor.as_deref(), Some("5:c"));
        let second = paginate(items.clone(), key, first.next_cursor.as_deref(), 2).unwrap();
        assert_eq!((second.items, second.next_cursor), (vec![(5, "a"), (1, "d")], None));
        assert!(matches!(paginate(items, key, Some("x"), 2), Err(ListError::InvalidCursor)));
    }
}
