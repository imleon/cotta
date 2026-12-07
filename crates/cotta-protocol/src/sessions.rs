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

/// Who runs a session now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionOwner {
    /// This daemon's Claude Code.
    Cotta,
    /// A Claude Code outside Cotta (a terminal).
    External,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionPhase {
    #[default]
    Idle,
    /// A turn runs.
    Busy,
    /// A turn waits for an approval or an answer.
    Waiting,
    /// No turn runs, but background tasks do.
    Background,
}

/// What Claude Code asks before using a tool: an approval, or (AskUserQuestion) questions to answer. The tool call's
/// block may reach the timeline about 100 ms after the request; `toolUseId` links them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApproval {
    pub request_id: String,
    pub tool_use_id: String,
    pub tool_name: String,
    pub input: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// A permission rule Claude Code offers to add with the approval ("allow always").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<serde_json::Value>,
}

/// A background task Claude Code runs for the session (a subagent, a background shell).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTask {
    pub task_id: String,
    pub task_type: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub total_tokens: u64,
    pub max_tokens: u64,
    pub percentage: f64,
}

/// A session's own choices; none means the machine's default.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnOptions {
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
}

/// A session's running state (daemon-api.md §3.4.1): replaced whole by each `state` event.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub owner: Option<SessionOwner>,
    pub phase: SessionPhase,
    pub active_turn_id: Option<String>,
    pub pending_approvals: Vec<PendingApproval>,
    pub background_tasks: Vec<BackgroundTask>,
    pub context_usage: Option<ContextUsage>,
    pub turn_options: TurnOptions,
    /// Why the latest turn Cotta ran failed outside the transcript (Claude Code exited, could not start, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// `POST /api/v2/sessions/:id/turns` and `POST /api/v2/projects/:id/sessions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitTurn {
    /// The client's id for this turn, which becomes its `turnId`: sending it again is answered as before.
    pub turn_id: String,
    pub text: String,
    #[serde(default)]
    pub turn_options: TurnOptions,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnAccepted {
    pub session_id: String,
    pub turn_id: String,
    /// The turn had been taken already (a retry).
    pub replayed: bool,
}

/// `POST /api/v2/sessions/:id/permissions/:requestId`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDecision {
    pub decision: PermissionChoice,
    /// Why, for a denial: Claude Code reads it.
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionChoice {
    Allow,
    /// Allow, and add the rule Claude Code suggested.
    AllowSuggestion,
    Deny,
}

/// `POST /api/v2/sessions/:id/questions/:requestId`: answers by question text, or declining to answer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswer {
    pub tool_use_id: String,
    #[serde(default)]
    pub answers: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default)]
    pub annotations: Option<serde_json::Value>,
}
