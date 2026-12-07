//! Projects and the session list (daemon-api.md §3.3, §4.1 decisions 18–22), written in Rust as the contract for the
//! Rust daemon.
use serde::{Deserialize, Serialize};

use crate::timeline::TokenUsage;

/// Every v2 list: no `nextCursor` means the end.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct List<T> {
    pub items: Vec<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// A project: a git repository (its worktrees included), or a directory outside any.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    /// Derived from the path as Claude Code names its project folders; clients take it from here, never compute it.
    pub project_id: String,
    pub name: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_ms: Option<u64>,
    pub session_count: u32,
}

/// What a session is doing, in one field for the list.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivity {
    #[default]
    Idle,
    Running,
    /// Waiting for an approval or an answer.
    Waiting,
    /// A Claude Code outside Cotta has it open.
    External,
    /// Its latest turn failed.
    Failed,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub project_id: String,
    /// Renamed, else Claude Code's title, else the first prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Where it was started: `cli`, `claude-desktop`, `sdk-cli`, …
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entrypoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_ms: Option<u64>,
    /// The first line of the latest prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_prompt: Option<String>,
    pub turn_count: u32,
    pub activity: SessionActivity,
    /// The linked worktree it runs in (none in the repository's main checkout).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The model that answered last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Tokens over the current branch of the session.
    pub usage: TokenUsage,
}
