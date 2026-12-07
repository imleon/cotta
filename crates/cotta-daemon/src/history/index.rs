//! The offset index (daemon-api.md §4.1, decision 10): for each session, where each turn is in its transcript and what
//! a page needs from the rest of the file (the lines off the current branch, the branches left, how later turns say
//! background tasks ended), plus the list's fields. No transcript line and no projection is stored: a page is read
//! from its byte range and projected on the spot. Everything here is derived, so a changed file is indexed again, and
//! an index of another schema is dropped.
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use cotta_protocol::timeline::{BlockContent, FullToolResult, TaskState, TokenUsage, Turn, TurnStatus};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::branch::{self, Node};
use super::project::{Projector, parse_timestamp};
use super::tools;
use super::{Line, parse_with_offsets};

const SCHEMA_VERSION: i64 = 2;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnRange {
    pub turn_id: String,
    pub start: u64,
    pub end: u64,
}

/// What projecting a page needs from outside it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PageContext {
    /// Where the lines off the current branch start.
    pub excluded: HashSet<u64>,
    pub abandoned: HashMap<String, u32>,
    pub tasks: HashMap<String, TaskState>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    /// Renamed, else Claude Code's title, else the first prompt (daemon-api.md §4.1, decision 19).
    pub title: Option<String>,
    /// Where it started (it decides the project).
    pub cwd: Option<String>,
    pub entrypoint: Option<String>,
    pub last_activity_ms: Option<u64>,
    pub last_prompt: Option<String>,
    pub turn_count: u32,
    pub model: Option<String>,
    pub usage: TokenUsage,
    pub last_turn_failed: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Scan {
    /// The bytes indexed: up to the last complete line.
    pub consumed: u64,
    pub turns: Vec<TurnRange>,
    pub context: PageContext,
    pub summary: Summary,
}

/// Whether the projector looks at a line at all (the rest is metadata).
fn projected(line: &serde_json::Value) -> bool {
    matches!(line["type"].as_str(), Some("user" | "assistant" | "system" | "attachment")) && line["isSidechain"] != true
}

fn first_line(text: &str, max: usize) -> String {
    let line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    line.chars().take(max).collect()
}

/// Indexes a transcript: one pass to find the branch, one to project it and note where each turn starts.
pub fn scan(bytes: &[u8]) -> Scan {
    let (lines, consumed) = parse_with_offsets(bytes, 0);
    let nodes: Vec<Node> = lines.iter().map(|l| Node::from_line(&l.value)).collect();
    let branch = branch::current(&nodes);
    let mut projector = Projector::new(branch.abandoned.clone());
    let mut starts = Vec::new();
    let mut excluded = HashSet::new();
    let mut summary = Summary::default();
    let (mut custom_title, mut ai_title) = (None, None);
    for (i, Line { start, value }) in lines.iter().enumerate() {
        match value["type"].as_str() {
            Some("custom-title") => custom_title = value["customTitle"].as_str().map(str::to_owned),
            Some("ai-title") => ai_title = value["aiTitle"].as_str().map(str::to_owned),
            _ => {}
        }
        if summary.cwd.is_none() {
            summary.cwd = value["cwd"].as_str().map(str::to_owned);
        }
        if summary.entrypoint.is_none() {
            summary.entrypoint = value["entrypoint"].as_str().map(str::to_owned);
        }
        if let Some(at) = value["timestamp"].as_str().and_then(parse_timestamp) {
            summary.last_activity_ms = Some(at);
        }
        if !branch.lines.contains(&i) {
            if projected(value) {
                excluded.insert(*start);
            }
            continue;
        }
        let before = projector.turns().len();
        projector.push(value);
        if projector.turns().len() > before {
            starts.push(*start);
        }
    }
    let turns: Vec<TurnRange> = projector
        .turns()
        .iter()
        .zip(&starts)
        .enumerate()
        .map(|(i, (turn, start))| TurnRange {
            turn_id: turn.meta.turn_id.clone(),
            start: *start,
            end: starts.get(i + 1).copied().unwrap_or(consumed),
        })
        .collect();
    let prompts = || {
        projector.turns().iter().flat_map(|t| &t.blocks).filter_map(|b| match &b.content {
            BlockContent::UserMessage { text, queued: false, .. } if !text.trim().is_empty() => Some(first_line(text, 200)),
            _ => None,
        })
    };
    summary.title = custom_title.or(ai_title).or_else(|| prompts().next());
    summary.last_prompt = prompts().next_back();
    summary.turn_count = projector.turns().len() as u32;
    summary.model = projector.turns().iter().rev().find_map(|t| t.meta.models.last().cloned());
    for turn in projector.turns() {
        summary.usage += turn.meta.usage;
    }
    summary.last_turn_failed = projector.turns().last().is_some_and(|t| t.meta.status == TurnStatus::Failed);
    Scan {
        consumed,
        turns,
        context: PageContext {
            excluded,
            abandoned: branch.abandoned,
            tasks: projector.task_outcomes(),
        },
        summary,
    }
}

/// Projects the turns in `bytes` (which start at `base` in the file). `last`: they end the session, so the latest
/// turn runs if the runtime says so; otherwise the turn after the page ended it.
pub fn project_page(bytes: &[u8], base: u64, context: &PageContext, last: bool, running: bool) -> Vec<Turn> {
    let (lines, _) = parse_with_offsets(bytes, base);
    let mut projector = Projector::new(context.abandoned.clone()).with_tasks(context.tasks.clone());
    for line in lines.iter().filter(|l| !context.excluded.contains(&l.start)) {
        projector.push(&line.value);
    }
    // The latest turn of the session is left as the transcript has it (as a whole timeline does), unless the runtime
    // says it runs; any other turn was ended by the next.
    if !last {
        projector.close_last();
    } else if running {
        projector.set_running(true);
    }
    projector.turns().to_vec()
}

/// A session as indexed.
#[derive(Clone, Debug)]
pub struct Entry {
    pub session_id: String,
    pub path: PathBuf,
    pub consumed: u64,
    pub turns: Vec<TurnRange>,
    pub context: PageContext,
    pub summary: Summary,
}

/// Turns, newest last, and the cursor for the ones before them (none at the start).
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub turns: Vec<Turn>,
    pub before: Option<String>,
}

/// The turn indexes of the page ending before `before` (the latest when none): None when that turn is unknown.
pub fn page_bounds(turn_ids: &[&str], before: Option<&str>, limit: usize) -> Option<(usize, usize)> {
    let end = match before {
        Some(id) => turn_ids.iter().position(|t| *t == id)?,
        None => turn_ids.len(),
    };
    Some((end.saturating_sub(limit.max(1)), end))
}

impl Entry {
    /// Reads and projects one page from the transcript.
    pub fn page(&self, before: Option<&str>, limit: usize, running: bool) -> anyhow::Result<Option<Page>> {
        let ids: Vec<&str> = self.turns.iter().map(|t| t.turn_id.as_str()).collect();
        let Some((start, end)) = page_bounds(&ids, before, limit) else {
            return Ok(None);
        };
        if start == end {
            return Ok(Some(Page {
                turns: Vec::new(),
                before: None,
            }));
        }
        let (from, to) = (self.turns[start].start, self.turns[end - 1].end);
        let bytes = self.read(from, to)?;
        let turns = project_page(&bytes, from, &self.context, end == self.turns.len(), running);
        Ok(Some(Page {
            turns,
            before: (start > 0).then(|| self.turns[start].turn_id.clone()),
        }))
    }

    fn read(&self, from: u64, to: u64) -> std::io::Result<Vec<u8>> {
        let mut file = std::fs::File::open(&self.path)?;
        file.seek(SeekFrom::Start(from))?;
        let mut bytes = vec![0; (to - from) as usize];
        file.read_exact(&mut bytes)?;
        Ok(bytes)
    }

    /// The whole result of a tool called in a turn (a tool call's block id is its tool use id); None when the turn,
    /// the call or its result is not there.
    pub fn result(&self, turn_id: &str, tool_use_id: &str) -> anyhow::Result<Option<FullToolResult>> {
        let Some(range) = self.turns.iter().find(|t| t.turn_id == turn_id) else {
            return Ok(None);
        };
        let bytes = self.read(range.start, range.end)?;
        let (lines, _) = parse_with_offsets(&bytes, range.start);
        let found = lines
            .iter()
            .filter(|l| !self.context.excluded.contains(&l.start) && l.value["type"] == "user")
            .flat_map(|l| l.value["message"]["content"].as_array().into_iter().flatten())
            .find(|part| part["type"] == "tool_result" && part["tool_use_id"] == tool_use_id);
        Ok(found.map(|part| FullToolResult {
            text: tools::result_text(&part["content"], "").0.unwrap_or_default(),
            is_error: part["is_error"] == true,
        }))
    }
}

pub struct Index {
    connection: Mutex<Connection>,
}

fn file_stamp(path: &Path) -> std::io::Result<(u64, i64)> {
    let meta = std::fs::metadata(path)?;
    let mtime = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    Ok((meta.len(), mtime))
}

impl Index {
    pub fn open(path: &Path) -> anyhow::Result<Index> {
        let connection = Connection::open(path)?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version != SCHEMA_VERSION {
            connection.execute_batch("DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS turns;")?;
        }
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS sessions (
                 session_id TEXT PRIMARY KEY, path TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
                 consumed INTEGER NOT NULL, context TEXT NOT NULL, summary TEXT NOT NULL, turn_count INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS turns (
                 session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, turn_id TEXT NOT NULL,
                 start INTEGER NOT NULL, end INTEGER NOT NULL, PRIMARY KEY (session_id, ordinal));",
        )?;
        connection.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        Ok(Index {
            connection: Mutex::new(connection),
        })
    }

    /// The session's list fields: from the index while the file is unchanged, else indexed again.
    pub fn summary(&self, session_id: &str, path: &Path) -> anyhow::Result<Summary> {
        let (size, mtime) = file_stamp(path)?;
        let stored: Option<String> = self
            .connection
            .lock()
            .unwrap()
            .query_row(
                "SELECT summary FROM sessions WHERE session_id = ?1 AND path = ?2 AND size = ?3 AND mtime_ms = ?4",
                params![session_id, path.to_string_lossy(), size as i64, mtime],
                |row| row.get(0),
            )
            .optional()?;
        match stored {
            Some(summary) => Ok(serde_json::from_str(&summary)?),
            None => Ok(self.entry(session_id, path)?.summary),
        }
    }

    /// Forgets the sessions not in `keep` (their transcripts are gone).
    pub fn retain(&self, keep: &HashSet<String>) -> anyhow::Result<()> {
        let connection = self.connection.lock().unwrap();
        let stored: Vec<String> = connection
            .prepare("SELECT session_id FROM sessions")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        for id in stored.iter().filter(|id| !keep.contains(*id)) {
            connection.execute("DELETE FROM turns WHERE session_id = ?1", [id])?;
            connection.execute("DELETE FROM sessions WHERE session_id = ?1", [id])?;
        }
        Ok(())
    }

    /// The session as indexed, indexing it again when its file changed (or moved).
    pub fn entry(&self, session_id: &str, path: &Path) -> anyhow::Result<Entry> {
        let (size, mtime) = file_stamp(path)?;
        let connection = self.connection.lock().unwrap();
        let stored = connection
            .query_row(
                "SELECT consumed, context, summary FROM sessions WHERE session_id = ?1 AND path = ?2 AND size = ?3 AND mtime_ms = ?4",
                params![session_id, path.to_string_lossy(), size as i64, mtime],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
            )
            .optional()?;
        if let Some((consumed, context, summary)) = stored {
            let mut statement = connection.prepare("SELECT turn_id, start, end FROM turns WHERE session_id = ?1 ORDER BY ordinal")?;
            let turns = statement
                .query_map([session_id], |row| {
                    Ok(TurnRange {
                        turn_id: row.get(0)?,
                        start: row.get::<_, i64>(1)? as u64,
                        end: row.get::<_, i64>(2)? as u64,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            return Ok(Entry {
                session_id: session_id.to_owned(),
                path: path.to_owned(),
                consumed: consumed as u64,
                turns,
                context: serde_json::from_str(&context)?,
                summary: serde_json::from_str(&summary)?,
            });
        }
        drop(connection);
        let bytes = std::fs::read(path)?;
        let scan = scan(&bytes);
        let mut connection = self.connection.lock().unwrap();
        let transaction = connection.transaction()?;
        transaction.execute("DELETE FROM turns WHERE session_id = ?1", [session_id])?;
        transaction.execute(
            "INSERT OR REPLACE INTO sessions (session_id, path, size, mtime_ms, consumed, context, summary, turn_count)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                session_id,
                path.to_string_lossy(),
                size as i64,
                mtime,
                scan.consumed as i64,
                serde_json::to_string(&scan.context)?,
                serde_json::to_string(&scan.summary)?,
                scan.turns.len() as i64
            ],
        )?;
        for (ordinal, turn) in scan.turns.iter().enumerate() {
            transaction.execute(
                "INSERT INTO turns (session_id, ordinal, turn_id, start, end) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![session_id, ordinal as i64, turn.turn_id, turn.start as i64, turn.end as i64],
            )?;
        }
        transaction.commit()?;
        Ok(Entry {
            session_id: session_id.to_owned(),
            path: path.to_owned(),
            consumed: scan.consumed,
            turns: scan.turns,
            context: scan.context,
            summary: scan.summary,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::history::Timeline;

    pub(crate) fn transcript() -> String {
        let lines = [
            json!({ "type": "custom-title", "customTitle": "Renamed" }),
            json!({ "type": "user", "uuid": "p1", "timestamp": "2026-01-01T00:00:00.000Z", "cwd": "/w", "entrypoint": "cli",
                    "message": { "content": "Start a task" } }),
            json!({ "type": "assistant", "uuid": "a1", "parentUuid": "p1", "message": { "id": "m1", "content": [
                { "type": "tool_use", "id": "t1", "name": "Agent", "input": { "description": "Look" } }] } }),
            json!({ "type": "user", "uuid": "r1", "parentUuid": "a1", "toolUseResult": { "agentId": "g1", "status": "async_launched" },
                    "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "launched" }] } }),
            // An edited prompt: the first try is left behind.
            json!({ "type": "user", "uuid": "p2", "parentUuid": "r1", "message": { "content": "Second" } }),
            json!({ "type": "user", "uuid": "p2b", "parentUuid": "r1", "message": { "content": "Second, edited" } }),
            json!({ "type": "assistant", "uuid": "a2", "parentUuid": "p2b", "message": { "id": "m2", "content": [{ "type": "text", "text": "ok" }] } }),
            json!({ "type": "user", "uuid": "n1", "parentUuid": "a2", "timestamp": "2026-01-01T00:05:00.000Z", "message": { "content":
                "<task-notification><task-id>g1</task-id><tool-use-id>t1</tool-use-id><status>completed</status><summary>Done</summary></task-notification>" } }),
        ];
        lines.iter().map(|l| format!("{l}\n")).collect()
    }

    #[test]
    fn pages_project_the_same_turns_as_the_whole_file() {
        let text = transcript();
        let scan = scan(text.as_bytes());
        assert_eq!(scan.turns.len(), 3);
        assert_eq!(scan.summary.title.as_deref(), Some("Renamed"));
        assert_eq!(scan.summary.entrypoint.as_deref(), Some("cli"));
        let whole = Timeline::new(&crate::history::parse_lines(text.as_bytes()));
        for (i, range) in scan.turns.iter().enumerate() {
            let bytes = &text.as_bytes()[range.start as usize..range.end as usize];
            let page = project_page(bytes, range.start, &scan.context, i + 1 == scan.turns.len(), false);
            assert_eq!(page, [whole.turns()[i].clone()], "turn {i}");
        }
        // The first turn's agent learned how it ended from the notification two turns later.
        assert_eq!(scan.context.tasks["t1"].status, "completed");
    }

    #[test]
    fn stores_and_pages_by_turn() {
        let dir = std::env::temp_dir().join(format!("cotta-index-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s1.jsonl");
        std::fs::write(&file, transcript()).unwrap();
        let index = Index::open(&dir.join("history.sqlite")).unwrap();
        let entry = index.entry("s1", &file).unwrap();
        let latest = entry.page(None, 2, false).unwrap().unwrap();
        assert_eq!(
            latest.turns.iter().map(|t| t.meta.turn_id.as_str()).collect::<Vec<_>>(),
            ["p2b", "n1"]
        );
        assert_eq!(latest.before.as_deref(), Some("p2b"));
        let older = entry.page(Some("p2b"), 2, false).unwrap().unwrap();
        assert_eq!(older.turns[0].meta.turn_id, "p1");
        assert_eq!(older.before, None);
        assert!(entry.page(Some("nope"), 2, false).unwrap().is_none());
        let full = entry.result("p1", "t1").unwrap().unwrap();
        assert_eq!((full.text.as_str(), full.is_error), ("launched", false));
        assert_eq!(entry.result("p2b", "t1").unwrap(), None);
        assert_eq!(entry.result("nope", "t1").unwrap(), None);
        // Read back from the index, unchanged.
        let again = index.entry("s1", &file).unwrap();
        assert_eq!(again.turns, entry.turns);
        assert_eq!(again.context, entry.context);
        let _ = std::fs::remove_dir_all(dir);
    }
}
