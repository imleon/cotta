//! The session timeline, as revised for the Rust daemon (docs/next-generation/daemon-api.md §4.1). These Rust types are
//! the contract: the daemon produces them and the app reads them. Turns and blocks come only from the transcript; the
//! live stream adds nothing but the text of the block being streamed (`BlockDelta`). Clients ignore fields they do not
//! know, and show an unknown `kind` as such rather than failing.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One main input (a prompt, a local command, a background task's notification) and everything up to its end.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    #[serde(flatten)]
    pub meta: TurnMeta,
    pub blocks: Vec<Block>,
}

/// A turn without its blocks: what `turn_meta` events carry.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnMeta {
    /// The uuid of the line that opened the turn.
    pub turn_id: String,
    pub status: TurnStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// The models that answered in this turn, in order of first use.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    #[serde(default)]
    pub usage: TokenUsage,
    /// The subagents started in this turn, for the icons at its foot.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagents: Vec<SubagentSummary>,
    /// Branches left behind here by `/rewind` (only the current branch is shown).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub abandoned_branches: u32,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// Waiting for an approval or an answer is the session's state, not the turn's.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    Running,
    #[default]
    Settled,
    Interrupted,
    Failed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl std::ops::AddAssign for TokenUsage {
    fn add_assign(&mut self, other: TokenUsage) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    /// Stable: the API message id and the block's position in it, the tool use id for a tool call, the line's uuid
    /// and position for the rest.
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
    #[serde(flatten)]
    pub content: BlockContent,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum BlockContent {
    /// The turn's input, or (`queued`) a message sent while it ran.
    UserMessage {
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ImageRef>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        queued: bool,
    },
    LocalCommand {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    AssistantText {
        text: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        streaming: bool,
    },
    Thinking {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        redacted: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        streaming: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    ToolCall(Box<ToolCall>),
    /// A background task (shell or subagent) ended; its tool call, in the turn that started it, is updated too.
    TaskNotification {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        summary: String,
    },
    PeerMessage {
        sender: String,
        content: String,
    },
    /// The context was compacted here; the turns before it can still be read.
    Compaction {
        trigger: CompactionTrigger,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pre_tokens: Option<u64>,
        /// What the model continues from (shown folded).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    Notice {
        level: NoticeLevel,
        source: NoticeSource,
        text: String,
    },
    /// Interrupted by the user: the turn's last block.
    Interrupt {
        text: String,
    },
    /// Why the turn failed.
    Error {
        message: String,
    },
    Unknown {
        raw_type: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub tool_use_id: String,
    pub tool_name: String,
    pub status: ToolStatus,
    /// How any tool is shown: e.g. "Bash" / "Run the tests", "mcp: linear · create_issue" / its first argument.
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    /// Only for the tools shown in their own way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<ToolDisplay>,
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ToolResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_mutation: Option<FileMutation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent: Option<SubagentSummary>,
    /// A background task it started, updated when the task ends (in a later turn).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<TaskState>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ToolDisplay {
    Bash {
        command: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        background: bool,
    },
    /// The change itself is the block's `file_mutation`.
    Edit {
        tool: EditTool,
        path: String,
    },
    Todo {
        items: Vec<TodoItem>,
    },
    Plan {
        plan: String,
    },
    /// AskUserQuestion: the questions, and the answers once given.
    Question {
        questions: Vec<QuestionItem>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        answers: Option<serde_json::Map<String, Value>>,
    },
    Agent {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
    },
    Skill {
        skill: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args: Option<String>,
        /// The skill's text as loaded (expandable).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditTool {
    Edit,
    Write,
    MultiEdit,
    NotebookEdit,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub content: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_form: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub multi_select: bool,
    pub options: Vec<QuestionOption>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// A tool's result: a preview inline; the whole of it from `blocks/:blockId/result`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    /// The whole text's size.
    pub bytes: u64,
    pub lines: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ImageRef>,
}

/// `GET /api/v2/sessions/:id/turns/:turnId/blocks/:blockId/result`: the whole text of a tool's result.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullToolResult {
    pub text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMutation {
    #[serde(rename = "type")]
    pub kind: FileMutationKind,
    pub path: String,
    pub hunks: Vec<PatchHunk>,
    /// A created file's content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileMutationKind {
    Update,
    Overwrite,
    Create,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchHunk {
    pub old_start: u64,
    pub old_lines: u64,
    pub new_start: u64,
    pub new_lines: u64,
    pub lines: Vec<String>,
}

/// A subagent, as its Agent call reports it; its own timeline is read by `agentId`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_uses: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// It forked the session: its timeline starts with the inherited context.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fork: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskState {
    pub task_id: String,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub image_id: String,
    pub media_type: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionTrigger {
    Manual,
    Auto,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeLevel {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeSource {
    ApiError,
    Hook,
    Informational,
    AwaySummary,
}

/// `GET /api/v2/sessions/:id/timeline`: a page of turns, oldest first, and the `seq` to follow it from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelinePage {
    pub turns: Vec<Turn>,
    /// For `?before=`: the page before this one; none at the start of the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    /// For the events' `Last-Event-ID`: what this page already shows.
    pub seq: String,
}

/// A session's events (`GET .../events`), each with the session's `seq`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TimelineEvent {
    /// A turn is new or its metadata changed (status, duration, models, tokens, subagents).
    TurnMeta { turn: TurnMeta },
    /// A block is new or replaced whole.
    Block { turn_id: String, block: Block },
    /// Text streamed onto a block (`assistant_text`, `thinking`); never before the block itself.
    BlockDelta { turn_id: String, block_id: String, append: String },
    /// The session's running state changed (replaces it whole).
    State { state: crate::sessions::SessionState },
    /// The events since the client's `seq` are gone: read the timeline again.
    Reset,
}
