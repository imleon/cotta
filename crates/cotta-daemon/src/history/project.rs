//! The timeline projector (daemon-api.md §4.1): one pass over the lines of the current branch, in file order, building
//! turns and blocks and reporting what each line changed, so the same code serves reading a page and following a
//! running session. A turn runs from one main input (a prompt, a local command, a task notification) to the next;
//! messages sent while it runs, compactions, notices and interruptions are blocks inside it.
use std::collections::HashMap;

use cotta_protocol::timeline::{
    Block, BlockContent, CompactionTrigger, NoticeLevel, NoticeSource, TaskState, TimelineEvent, TokenUsage, ToolCall, ToolDisplay,
    ToolStatus, Turn, TurnStatus,
};
use serde_json::Value;

use super::tools;

/// What a line changed: a turn's metadata, or one of its blocks (by position).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Change {
    Turn(usize),
    Block(usize, usize),
}

#[derive(Default)]
struct TurnState {
    /// Ended by a `turn_duration` line, the next input, or an interruption.
    closed: bool,
    interrupted: bool,
    failed: bool,
    last_timestamp_ms: Option<u64>,
    /// Usage per API message: each of its lines repeats it, so it counts once (the latest).
    usage: HashMap<String, TokenUsage>,
}

#[derive(Default)]
pub struct Projector {
    turns: Vec<Turn>,
    states: Vec<TurnState>,
    /// Where each tool call is, by tool use id.
    tools: HashMap<String, (usize, usize)>,
    /// The last local command, for the output that follows it.
    last_command: Option<(usize, usize)>,
    /// The last compaction, for the summary that follows it.
    last_compaction: Option<(usize, usize)>,
    /// Left branches, by the uuid of the line kept (see [`super::branch`]).
    abandoned: HashMap<String, u32>,
    /// Whether the session is running a turn now (the runtime knows; the transcript does not say).
    running: bool,
    /// How background tasks ended, by the tool use that started them: known up front when projecting a page, whose
    /// notifications come in later turns.
    tasks: HashMap<String, TaskState>,
}

/// Milliseconds since the epoch from an ISO 8601 UTC time (`2026-11-27T16:13:58.149Z`).
pub fn parse_timestamp(value: &str) -> Option<u64> {
    let b = value.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[10] != b'T' {
        return None;
    }
    let num = |s: &str| s.parse::<i64>().ok();
    let (y, m, d) = (num(&value[0..4])?, num(&value[5..7])?, num(&value[8..10])?);
    let (h, min, s) = (num(&value[11..13])?, num(&value[14..16])?, num(&value[17..19])?);
    let millis = match value.get(19..20) {
        Some(".") => {
            let digits: String = value[20..].chars().take_while(char::is_ascii_digit).collect();
            format!("{digits:0<3}")[..3].parse::<i64>().ok()?
        }
        _ => 0,
    };
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(((days * 86_400 + h * 3600 + min * 60 + s) * 1000) + millis).ok()
}

/// What kind of input a user line is.
enum UserLine {
    Prompt {
        text: String,
        images: Vec<cotta_protocol::timeline::ImageRef>,
    },
    Command {
        command: String,
        args: Option<String>,
    },
    CommandOutput(String),
    Interrupt(String),
    TaskNotification {
        task_id: Option<String>,
        tool_use_id: Option<String>,
        status: Option<String>,
        summary: String,
    },
    CompactSummary(String),
    /// A skill's text, loaded for the call it names.
    SkillContent {
        tool_use_id: String,
        text: String,
    },
    ToolResults,
    Skip,
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let open = format!("<{name}>");
    let start = text.find(&open)? + open.len();
    let end = start + text[start..].find(&format!("</{name}>"))?;
    Some(text[start..end].trim())
}

fn content_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|p| p["type"] == "text")
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

fn command_line(text: &str) -> Option<UserLine> {
    let trimmed = text.trim_start();
    if trimmed.starts_with("<command-name>") {
        return Some(UserLine::Command {
            command: tag(text, "command-name")?.to_owned(),
            args: tag(text, "command-args").filter(|a| !a.is_empty()).map(str::to_owned),
        });
    }
    if trimmed.starts_with("<local-command-stdout>") || trimmed.starts_with("<local-command-stderr>") {
        let output = tag(text, "local-command-stdout")
            .or_else(|| tag(text, "local-command-stderr"))
            .unwrap_or("");
        return Some(UserLine::CommandOutput(output.to_owned()));
    }
    None
}

fn classify_user(line: &Value) -> UserLine {
    let content = &line["message"]["content"];
    if line["isCompactSummary"] == true {
        return UserLine::CompactSummary(content_text(content));
    }
    if line["isMeta"] == true {
        return match line["sourceToolUseID"].as_str() {
            Some(id) => UserLine::SkillContent {
                tool_use_id: id.to_owned(),
                text: content_text(content),
            },
            None => UserLine::Skip,
        };
    }
    if let Some(parts) = content.as_array()
        && parts.iter().any(|p| p["type"] == "tool_result")
    {
        return UserLine::ToolResults;
    }
    let text = content_text(content);
    let trimmed = text.trim_start();
    if let Some(command) = command_line(&text) {
        return command;
    }
    if trimmed.starts_with("<local-command-caveat>") {
        return UserLine::Skip;
    }
    if let Some(rest) = trimmed.strip_prefix("[Request interrupted by user") {
        let detail = rest.trim_end_matches(']').trim();
        let text = if detail.is_empty() {
            "Interrupted".to_owned()
        } else {
            format!("Interrupted {detail}")
        };
        return UserLine::Interrupt(text);
    }
    if trimmed.starts_with("<task-notification>") {
        return UserLine::TaskNotification {
            task_id: tag(&text, "task-id").map(str::to_owned),
            tool_use_id: tag(&text, "tool-use-id").map(str::to_owned),
            status: tag(&text, "status").map(str::to_owned),
            summary: tag(&text, "summary").unwrap_or(trimmed).to_owned(),
        };
    }
    let uuid = line["uuid"].as_str().unwrap_or("");
    let images = content
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .filter(|(_, p)| p["type"] == "image")
        .map(|(i, p)| cotta_protocol::timeline::ImageRef {
            image_id: format!("{uuid}:{i}"),
            media_type: p["source"]["media_type"].as_str().unwrap_or("image/png").to_owned(),
        })
        .collect();
    UserLine::Prompt { text, images }
}

fn usage(value: &Value) -> Option<TokenUsage> {
    value.is_object().then(|| TokenUsage {
        input: value["input_tokens"].as_u64().unwrap_or(0),
        output: value["output_tokens"].as_u64().unwrap_or(0),
        cache_read: value["cache_read_input_tokens"].as_u64().unwrap_or(0),
        cache_write: value["cache_creation_input_tokens"].as_u64().unwrap_or(0),
    })
}

impl Projector {
    pub fn new(abandoned: HashMap<String, u32>) -> Projector {
        Projector {
            abandoned,
            ..Projector::default()
        }
    }

    /// For a page: what later turns report about this page's background tasks.
    pub fn with_tasks(mut self, tasks: HashMap<String, TaskState>) -> Projector {
        self.tasks = tasks;
        self
    }

    pub fn turns(&self) -> &[Turn] {
        &self.turns
    }

    /// How the background tasks started so far ended (those that did), by the tool use that started them.
    pub fn task_outcomes(&self) -> HashMap<String, TaskState> {
        self.turns
            .iter()
            .flat_map(|t| &t.blocks)
            .filter_map(|b| match &b.content {
                BlockContent::ToolCall(call) => Some((call.tool_use_id.clone(), call.task.clone()?)),
                _ => None,
            })
            .collect()
    }

    /// Ends the latest turn: on a page, the next turn (not on the page) ended it.
    pub fn close_last(&mut self) {
        self.close(&mut Vec::new());
    }

    /// The events for what changed, in order (a turn's metadata before its blocks).
    pub fn events(&self, changes: &[Change]) -> Vec<TimelineEvent> {
        let mut seen = std::collections::HashSet::new();
        changes
            .iter()
            .filter(|c| seen.insert(**c))
            .map(|change| match *change {
                Change::Turn(t) => TimelineEvent::TurnMeta {
                    turn: self.turns[t].meta.clone(),
                },
                Change::Block(t, b) => TimelineEvent::Block {
                    turn_id: self.turns[t].meta.turn_id.clone(),
                    block: self.turns[t].blocks[b].clone(),
                },
            })
            .collect()
    }

    /// The runtime says whether the latest turn is still running; if not, it is settled (its unfinished calls
    /// interrupted).
    pub fn set_running(&mut self, running: bool) -> Vec<Change> {
        self.running = running;
        let mut changes = Vec::new();
        if let Some(last) = self.turns.len().checked_sub(1) {
            if !running {
                self.finish_tools(last, &mut changes);
            }
            self.refresh(last, &mut changes);
        }
        changes
    }

    fn status(&self, t: usize) -> TurnStatus {
        let state = &self.states[t];
        if state.failed {
            TurnStatus::Failed
        } else if state.interrupted {
            TurnStatus::Interrupted
        } else if !state.closed && self.running && t + 1 == self.turns.len() {
            TurnStatus::Running
        } else {
            TurnStatus::Settled
        }
    }

    /// Recomputes a turn's status (and usage), reporting it when it changed.
    fn refresh(&mut self, t: usize, changes: &mut Vec<Change>) {
        let status = self.status(t);
        let usage = self.states[t].usage.values().fold(TokenUsage::default(), |mut sum, u| {
            sum += *u;
            sum
        });
        let meta = &mut self.turns[t].meta;
        if meta.duration_ms.is_none()
            && self.states[t].closed
            && let (Some(start), Some(end)) = (meta.started_at_ms, self.states[t].last_timestamp_ms)
        {
            meta.duration_ms = Some(end.saturating_sub(start));
        }
        if meta.status != status || meta.usage != usage {
            meta.status = status;
            meta.usage = usage;
            changes.push(Change::Turn(t));
        }
    }

    /// Unfinished tool calls of a turn that is over were interrupted (background tasks report on their own).
    fn finish_tools(&mut self, t: usize, changes: &mut Vec<Change>) {
        for (b, block) in self.turns[t].blocks.iter_mut().enumerate() {
            if let BlockContent::ToolCall(call) = &mut block.content
                && call.status == ToolStatus::Running
            {
                call.status = ToolStatus::Interrupted;
                changes.push(Change::Block(t, b));
            }
        }
    }

    fn close(&mut self, changes: &mut Vec<Change>) {
        if let Some(t) = self.turns.len().checked_sub(1)
            && !self.states[t].closed
        {
            self.states[t].closed = true;
            self.finish_tools(t, changes);
            self.refresh(t, changes);
        }
    }

    fn open(&mut self, line: &Value, changes: &mut Vec<Change>) -> usize {
        self.close(changes);
        let turn_id = line["uuid"].as_str().unwrap_or_default().to_owned();
        let abandoned = self.abandoned.get(&turn_id).copied().unwrap_or(0);
        self.turns.push(Turn {
            meta: cotta_protocol::timeline::TurnMeta {
                turn_id,
                status: TurnStatus::Running,
                started_at_ms: line["timestamp"].as_str().and_then(parse_timestamp),
                cwd: line["cwd"].as_str().map(str::to_owned),
                abandoned_branches: abandoned,
                ..Default::default()
            },
            blocks: Vec::new(),
        });
        self.states.push(TurnState::default());
        let t = self.turns.len() - 1;
        self.turns[t].meta.status = self.status(t);
        changes.push(Change::Turn(t));
        t
    }

    /// The turn a line that is not an input belongs to: the latest; a line before any input opens one of its own.
    fn current(&mut self, line: &Value, changes: &mut Vec<Change>) -> usize {
        match self.turns.len().checked_sub(1) {
            Some(t) => t,
            None => self.open(line, changes),
        }
    }

    fn add(&mut self, t: usize, block: Block, changes: &mut Vec<Change>) -> usize {
        self.turns[t].blocks.push(block);
        let b = self.turns[t].blocks.len() - 1;
        changes.push(Change::Block(t, b));
        b
    }

    fn block_mut(&mut self, at: (usize, usize)) -> &mut Block {
        &mut self.turns[at.0].blocks[at.1]
    }

    fn tool_mut(&mut self, tool_use_id: &str) -> Option<((usize, usize), &mut ToolCall)> {
        let at = *self.tools.get(tool_use_id)?;
        match &mut self.turns[at.0].blocks[at.1].content {
            BlockContent::ToolCall(call) => Some((at, call)),
            _ => None,
        }
    }

    /// Projects one line of the current branch (sidechain and metadata lines are skipped here).
    pub fn push(&mut self, line: &Value) -> Vec<Change> {
        let mut changes = Vec::new();
        if line["isSidechain"] == true {
            return changes;
        }
        let timestamp_ms = line["timestamp"].as_str().and_then(parse_timestamp);
        match line["type"].as_str() {
            Some("user") => self.user(line, timestamp_ms, &mut changes),
            Some("assistant") => self.assistant(line, timestamp_ms, &mut changes),
            Some("system") => self.system(line, timestamp_ms, &mut changes),
            Some("attachment") => self.attachment(line, timestamp_ms, &mut changes),
            _ => return changes,
        }
        if let Some(t) = self.turns.len().checked_sub(1)
            && timestamp_ms.is_some()
        {
            self.states[t].last_timestamp_ms = timestamp_ms;
        }
        changes
    }

    fn user(&mut self, line: &Value, timestamp_ms: Option<u64>, changes: &mut Vec<Change>) {
        let uuid = line["uuid"].as_str().unwrap_or_default().to_owned();
        match classify_user(line) {
            UserLine::Prompt { text, images } => {
                let t = self.open(line, changes);
                let block = Block {
                    id: format!("{uuid}:0"),
                    timestamp_ms,
                    content: BlockContent::UserMessage {
                        text,
                        images,
                        queued: false,
                    },
                };
                self.add(t, block, changes);
            }
            UserLine::Command { command, args } => {
                let t = self.open(line, changes);
                let block = Block {
                    id: format!("{uuid}:0"),
                    timestamp_ms,
                    content: BlockContent::LocalCommand {
                        command,
                        args,
                        output: None,
                    },
                };
                let b = self.add(t, block, changes);
                self.last_command = Some((t, b));
            }
            UserLine::CommandOutput(text) => self.command_output(text, changes),
            UserLine::Interrupt(text) => {
                let t = self.current(line, changes);
                let block = Block {
                    id: format!("{uuid}:0"),
                    timestamp_ms,
                    content: BlockContent::Interrupt { text },
                };
                self.add(t, block, changes);
                self.states[t].interrupted = true;
                self.close(changes);
                self.refresh(t, changes);
            }
            UserLine::TaskNotification {
                task_id,
                tool_use_id,
                status,
                summary,
            } => {
                let t = self.open(line, changes);
                let block = Block {
                    id: format!("{uuid}:0"),
                    timestamp_ms,
                    content: BlockContent::TaskNotification {
                        task_id: task_id.clone(),
                        tool_use_id: tool_use_id.clone(),
                        status: status.clone(),
                        summary,
                    },
                };
                self.add(t, block, changes);
                // The call that started the task, in its own turn, learns how it ended.
                if let (Some(id), Some(task_id), Some(status)) = (tool_use_id, task_id, status)
                    && let Some((at, call)) = self.tool_mut(&id)
                {
                    call.task = Some(TaskState {
                        task_id,
                        status: status.clone(),
                    });
                    if let Some(agent) = &mut call.subagent {
                        agent.status = Some(status);
                    }
                    let turn = at.0;
                    changes.push(Change::Block(at.0, at.1));
                    self.refresh_subagents(turn, changes);
                }
            }
            UserLine::CompactSummary(text) => {
                if let Some(at) = self.last_compaction.take()
                    && let BlockContent::Compaction { summary, .. } = &mut self.block_mut(at).content
                {
                    *summary = Some(text);
                    changes.push(Change::Block(at.0, at.1));
                }
            }
            UserLine::SkillContent { tool_use_id, text } => {
                if let Some((at, call)) = self.tool_mut(&tool_use_id)
                    && let Some(ToolDisplay::Skill { content, .. }) = &mut call.display
                {
                    *content = Some(text);
                    changes.push(Change::Block(at.0, at.1));
                }
            }
            UserLine::ToolResults => self.tool_results(line, changes),
            UserLine::Skip => {}
        }
    }

    fn command_output(&mut self, text: String, changes: &mut Vec<Change>) {
        if let Some(at) = self.last_command
            && let BlockContent::LocalCommand { output, .. } = &mut self.block_mut(at).content
        {
            let joined = match output.take() {
                Some(before) if !before.is_empty() => format!("{before}\n{text}"),
                _ => text,
            };
            *output = (!joined.is_empty()).then_some(joined);
            changes.push(Change::Block(at.0, at.1));
        }
    }

    fn tool_results(&mut self, line: &Value, changes: &mut Vec<Change>) {
        let parts = line["message"]["content"].as_array().cloned().unwrap_or_default();
        let results: Vec<&Value> = parts.iter().filter(|p| p["type"] == "tool_result").collect();
        // What Claude Code recorded about the result (a patch, a subagent, answers) belongs to a line's only result.
        let output = if results.len() == 1 { &line["toolUseResult"] } else { &Value::Null };
        let mut touched = Vec::new();
        for part in results {
            let Some(id) = part["tool_use_id"].as_str() else { continue };
            let Some((at, call)) = self.tool_mut(id) else { continue };
            let is_error = part["is_error"] == true;
            call.result = Some(tools::result(&part["content"], is_error, &format!("{id}:result")));
            call.status = if is_error { ToolStatus::Failed } else { ToolStatus::Completed };
            if !output.is_null() {
                call.file_mutation = tools::file_mutation(&call.tool_name, &call.input, output);
                if matches!(call.tool_name.as_str(), "Agent" | "Task") {
                    call.subagent = tools::subagent(&call.input, output);
                    if let (Some(agent), Some(task)) = (&mut call.subagent, &call.task) {
                        agent.status = Some(task.status.clone());
                    }
                }
                if let Some(ToolDisplay::Question { answers, .. }) = &mut call.display {
                    *answers = output["answers"].as_object().cloned();
                }
            }
            touched.push(at);
        }
        for at in touched {
            changes.push(Change::Block(at.0, at.1));
            self.refresh_subagents(at.0, changes);
        }
    }

    /// The turn's subagent list (for the icons at its foot), from its Agent calls.
    fn refresh_subagents(&mut self, t: usize, changes: &mut Vec<Change>) {
        let subagents: Vec<_> = self.turns[t]
            .blocks
            .iter()
            .filter_map(|b| match &b.content {
                BlockContent::ToolCall(call) => call.subagent.clone(),
                _ => None,
            })
            .collect();
        if self.turns[t].meta.subagents != subagents {
            self.turns[t].meta.subagents = subagents;
            changes.push(Change::Turn(t));
        }
    }

    fn assistant(&mut self, line: &Value, timestamp_ms: Option<u64>, changes: &mut Vec<Change>) {
        let t = self.current(line, changes);
        let message = &line["message"];
        let message_id = message["id"].as_str().or(line["uuid"].as_str()).unwrap_or_default().to_owned();
        if line["isApiErrorMessage"] == true {
            let text = content_text(&message["content"]);
            let block = Block {
                id: format!("{message_id}:error"),
                timestamp_ms,
                content: BlockContent::Error {
                    message: if text.is_empty() { "The request failed.".into() } else { text },
                },
            };
            self.add(t, block, changes);
            self.states[t].failed = true;
            self.refresh(t, changes);
            return;
        }
        if let Some(model) = message["model"].as_str().filter(|m| !m.starts_with('<'))
            && !self.turns[t].meta.models.iter().any(|m| m == model)
        {
            self.turns[t].meta.models.push(model.to_owned());
            changes.push(Change::Turn(t));
        }
        if let Some(usage) = usage(&message["usage"]) {
            self.states[t].usage.insert(message_id.clone(), usage);
            self.refresh(t, changes);
        }
        let base = line["apiBlockIndex"].as_u64();
        for (i, part) in message["content"].as_array().into_iter().flatten().enumerate() {
            let index = base.map_or(i as u64, |b| b + i as u64);
            let id = format!("{message_id}:{index}");
            let content = match part["type"].as_str() {
                Some("text") => match part["text"].as_str().filter(|t| !t.trim().is_empty()) {
                    Some(text) => BlockContent::AssistantText {
                        text: text.to_owned(),
                        streaming: false,
                    },
                    None => continue,
                },
                Some("thinking") => BlockContent::Thinking {
                    text: part["thinking"].as_str().filter(|t| !t.is_empty()).map(str::to_owned),
                    redacted: false,
                    streaming: false,
                    duration_ms: line["thinkingDurationMs"].as_u64(),
                },
                Some("redacted_thinking") => BlockContent::Thinking {
                    text: None,
                    redacted: true,
                    streaming: false,
                    duration_ms: None,
                },
                Some("tool_use") => {
                    let (Some(tool_use_id), Some(name)) = (part["id"].as_str(), part["name"].as_str()) else {
                        continue;
                    };
                    if tools::hidden(name) {
                        continue;
                    }
                    let input = part["input"].clone();
                    let (title, subtitle) = tools::title(name, &input);
                    let block = Block {
                        id: tool_use_id.to_owned(),
                        timestamp_ms,
                        content: BlockContent::ToolCall(Box::new(ToolCall {
                            tool_use_id: tool_use_id.to_owned(),
                            tool_name: name.to_owned(),
                            status: ToolStatus::Running,
                            title,
                            subtitle,
                            display: tools::display(name, &input),
                            input,
                            result: None,
                            file_mutation: None,
                            subagent: None,
                            task: self.tasks.get(tool_use_id).cloned(),
                        })),
                    };
                    let b = self.add(t, block, changes);
                    self.tools.insert(tool_use_id.to_owned(), (t, b));
                    continue;
                }
                Some(other) => BlockContent::Unknown {
                    raw_type: other.to_owned(),
                },
                None => continue,
            };
            self.add(t, Block { id, timestamp_ms, content }, changes);
        }
    }

    fn notice(
        &mut self,
        line: &Value,
        timestamp_ms: Option<u64>,
        level: NoticeLevel,
        source: NoticeSource,
        text: String,
        changes: &mut Vec<Change>,
    ) {
        let t = self.current(line, changes);
        let block = Block {
            id: format!("{}:0", line["uuid"].as_str().unwrap_or_default()),
            timestamp_ms,
            content: BlockContent::Notice { level, source, text },
        };
        self.add(t, block, changes);
    }

    fn system(&mut self, line: &Value, timestamp_ms: Option<u64>, changes: &mut Vec<Change>) {
        let content = line["content"].as_str().unwrap_or_default().to_owned();
        match line["subtype"].as_str() {
            Some("turn_duration") => {
                if let Some(t) = self.turns.len().checked_sub(1) {
                    self.turns[t].meta.duration_ms = line["durationMs"].as_u64();
                    changes.push(Change::Turn(t));
                    self.close(changes);
                }
            }
            Some("local_command") => match command_line(&content) {
                Some(UserLine::Command { command, args }) => {
                    let t = self.open(line, changes);
                    let block = Block {
                        id: format!("{}:0", line["uuid"].as_str().unwrap_or_default()),
                        timestamp_ms,
                        content: BlockContent::LocalCommand {
                            command,
                            args,
                            output: None,
                        },
                    };
                    let b = self.add(t, block, changes);
                    self.last_command = Some((t, b));
                }
                Some(UserLine::CommandOutput(text)) => self.command_output(text, changes),
                _ => {}
            },
            Some("compact_boundary") => {
                let t = self.current(line, changes);
                let metadata = &line["compactMetadata"];
                let block = Block {
                    id: format!("{}:0", line["uuid"].as_str().unwrap_or_default()),
                    timestamp_ms,
                    content: BlockContent::Compaction {
                        trigger: if metadata["trigger"] == "manual" {
                            CompactionTrigger::Manual
                        } else {
                            CompactionTrigger::Auto
                        },
                        pre_tokens: metadata["preTokens"].as_u64(),
                        summary: None,
                    },
                };
                let b = self.add(t, block, changes);
                self.last_compaction = Some((t, b));
            }
            Some("stop_hook_summary") => {
                let errors: Vec<String> = line["hookErrors"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|e| e.as_str().map(str::to_owned).unwrap_or_else(|| e.to_string()))
                    .collect();
                if !errors.is_empty() {
                    self.notice(
                        line,
                        timestamp_ms,
                        NoticeLevel::Warning,
                        NoticeSource::Hook,
                        errors.join("\n"),
                        changes,
                    );
                }
                if line["preventedContinuation"] == true {
                    let reason = line["stopReason"]
                        .as_str()
                        .filter(|r| !r.is_empty())
                        .unwrap_or("A hook stopped the turn.");
                    self.notice(
                        line,
                        timestamp_ms,
                        NoticeLevel::Warning,
                        NoticeSource::Hook,
                        reason.to_owned(),
                        changes,
                    );
                }
            }
            Some("informational") if !content.is_empty() => {
                self.notice(line, timestamp_ms, NoticeLevel::Info, NoticeSource::Informational, content, changes)
            }
            Some("away_summary") if !content.is_empty() => {
                self.notice(line, timestamp_ms, NoticeLevel::Info, NoticeSource::AwaySummary, content, changes)
            }
            Some("api_error") => {
                let text = line["error"]["message"]
                    .as_str()
                    .map(str::to_owned)
                    .or_else(|| (!content.is_empty()).then_some(content))
                    .unwrap_or_else(|| "The API request failed; retrying.".into());
                self.notice(line, timestamp_ms, NoticeLevel::Warning, NoticeSource::ApiError, text, changes)
            }
            _ => {}
        }
    }

    fn attachment(&mut self, line: &Value, timestamp_ms: Option<u64>, changes: &mut Vec<Change>) {
        let attachment = &line["attachment"];
        // A message the user sent while the turn ran: part of that turn.
        if attachment["type"] == "queued_command"
            && attachment["commandMode"] != "task-notification"
            && let Some(prompt) = attachment["prompt"].as_str()
        {
            let t = self.current(line, changes);
            let block = Block {
                id: format!("{}:0", line["uuid"].as_str().unwrap_or_default()),
                timestamp_ms,
                content: BlockContent::UserMessage {
                    text: prompt.to_owned(),
                    images: Vec::new(),
                    queued: true,
                },
            };
            self.add(t, block, changes);
        }
    }
}

#[cfg(test)]
mod tests {
    use cotta_protocol::timeline::FileMutationKind;
    use serde_json::json;

    use super::*;

    fn prompt(uuid: &str, text: &str, at: &str) -> Value {
        json!({ "type": "user", "uuid": uuid, "timestamp": at, "cwd": "/w", "message": { "role": "user", "content": text } })
    }

    fn assistant(uuid: &str, message: &str, index: u64, part: Value, usage: Value) -> Value {
        json!({ "type": "assistant", "uuid": uuid, "apiBlockIndex": index, "timestamp": "2026-01-01T00:00:01.000Z",
                "message": { "id": message, "model": "claude-opus-5-5", "content": [part], "usage": usage } })
    }

    fn result(uuid: &str, tool_use_id: &str, text: &str, output: Value) -> Value {
        json!({ "type": "user", "uuid": uuid, "toolUseResult": output,
                "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": tool_use_id, "content": text }] } })
    }

    fn project(lines: &[Value]) -> Projector {
        let mut projector = Projector::default();
        for line in lines {
            projector.push(line);
        }
        projector
    }

    #[test]
    fn a_turn_runs_from_its_input_to_the_next() {
        let usage = json!({ "input_tokens": 3, "output_tokens": 5, "cache_read_input_tokens": 7, "cache_creation_input_tokens": 11 });
        let lines = vec![
            prompt("u1", "Run the tests", "2026-01-01T00:00:00.000Z"),
            assistant("a1", "m1", 0, json!({ "type": "thinking", "thinking": "" }), usage.clone()),
            assistant("a2", "m1", 1, json!({ "type": "text", "text": "Running." }), usage.clone()),
            assistant(
                "a3",
                "m1",
                2,
                json!({ "type": "tool_use", "id": "t1", "name": "Bash", "input": { "command": "cargo test", "description": "Run the tests" } }),
                usage,
            ),
            result("r1", "t1", "ok", json!({ "stdout": "ok" })),
            json!({ "type": "system", "subtype": "turn_duration", "durationMs": 1234, "uuid": "d1" }),
            prompt("u2", "Thanks", "2026-01-01T00:01:00.000Z"),
        ];
        let projector = project(&lines);
        let turns = projector.turns();
        assert_eq!(turns.len(), 2);
        let first = &turns[0];
        assert_eq!(first.meta.status, TurnStatus::Settled);
        assert_eq!(first.meta.duration_ms, Some(1234));
        assert_eq!(first.meta.models, ["claude-opus-5-5"]);
        // One API message over three lines counts once.
        assert_eq!(first.meta.usage.output, 5);
        let ids: Vec<&str> = first.blocks.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, ["u1:0", "m1:0", "m1:1", "t1"]);
        let BlockContent::ToolCall(call) = &first.blocks[3].content else {
            panic!()
        };
        assert_eq!((call.status, call.title.as_str()), (ToolStatus::Completed, "Bash"));
        assert_eq!(call.result.as_ref().unwrap().preview.as_deref(), Some("ok"));
    }

    fn call(block: &Block) -> &ToolCall {
        match &block.content {
            BlockContent::ToolCall(call) => call,
            other => panic!("not a tool call: {other:?}"),
        }
    }

    /// The cases of the TS projection's tests (project-turn.test.ts, removed with the TS daemon), under the revised contract:
    /// tools get titles and keep a special display only where one is rendered; results are previews.
    #[test]
    fn tools_as_the_ts_projection_tested_them() {
        let none = json!({});
        let tool = |uuid: &str, message: &str, id: &str, name: &str, input: Value| {
            assistant(
                uuid,
                message,
                0,
                json!({ "type": "tool_use", "id": id, "name": name, "input": input }),
                none.clone(),
            )
        };
        let failed = json!({ "type": "user", "uuid": "r2",
            "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "grep", "content": [{ "type": "text", "text": "no match" }], "is_error": true }] } });
        let hunks = json!([{ "oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": ["-a", "+b"] }]);
        let questions =
            json!([{ "question": "Which?", "header": "Pick", "options": [{ "label": "A" }, { "label": "B", "description": "second" }] }]);
        let long = "x".repeat(tools::RESULT_PREVIEW_BYTES + 10);
        let lines = vec![
            prompt("u1", "run it", "2026-01-01T00:00:00.000Z"),
            tool("a1", "m1", "bash", "Bash", json!({ "command": "ls", "description": "List" })),
            result("r1", "bash", "a\nb", json!({})),
            tool("a2", "m2", "grep", "Grep", json!({ "pattern": "foo", "path": "src" })),
            failed,
            tool("a3", "m3", "mcp", "mcp__linear__create_issue", json!({ "a": 1 })),
            result("r3", "mcp", "ok", json!({})),
            tool(
                "a4",
                "m4",
                "edit",
                "Edit",
                json!({ "file_path": "/x.ts", "old_string": "a", "new_string": "b" }),
            ),
            result("r4", "edit", "updated", json!({ "filePath": "/x.ts", "structuredPatch": hunks })),
            tool("a5", "m5", "read", "Read", json!({ "file_path": "/big" })),
            result("r5", "read", &long, json!({})),
            tool("a6", "m6", "ask", "AskUserQuestion", json!({ "questions": questions })),
            result("r6", "ask", "answered", json!({ "answers": { "Which?": "B" } })),
            tool("a7", "m7", "task", "TaskCreate", json!({})),
            tool(
                "a8",
                "m8",
                "todo",
                "TodoWrite",
                json!({ "todos": [{ "content": "one", "status": "in_progress" }] }),
            ),
            tool("a9", "m9", "left", "Write", json!({ "file_path": "/f", "content": "x" })),
            prompt("u2", "next", "2026-01-01T00:01:00.000Z"),
        ];
        let projector = project(&lines);
        let turn = &projector.turns()[0];
        let ids: Vec<&str> = turn.blocks.iter().map(|b| b.id.as_str()).collect();
        // Claude Code's own task bookkeeping is not shown.
        assert_eq!(ids, ["u1:0", "bash", "grep", "mcp", "edit", "read", "ask", "todo", "left"]);

        let bash = call(&turn.blocks[1]);
        assert_eq!(bash.status, ToolStatus::Completed);
        assert!(matches!(&bash.display, Some(ToolDisplay::Bash { command, .. }) if command == "ls"));
        assert_eq!(bash.result.as_ref().unwrap().preview.as_deref(), Some("a\nb"));

        let grep = call(&turn.blocks[2]);
        assert_eq!(grep.status, ToolStatus::Failed);
        assert!(grep.result.as_ref().unwrap().is_error);
        // Searches have a title only.
        assert_eq!(grep.display, None);

        let mcp = call(&turn.blocks[3]);
        assert_eq!((mcp.display.as_ref(), &mcp.input), (None, &json!({ "a": 1 })));
        assert!(mcp.title.contains("linear"), "{}", mcp.title);

        let edit = call(&turn.blocks[4]);
        assert!(matches!(&edit.display, Some(ToolDisplay::Edit { path, .. }) if path == "/x.ts"));
        let mutation = edit.file_mutation.as_ref().unwrap();
        assert_eq!(
            (mutation.kind, mutation.path.as_str(), mutation.hunks.len()),
            (FileMutationKind::Update, "/x.ts", 1)
        );

        let read = call(&turn.blocks[5]).result.as_ref().unwrap();
        assert!(read.truncated);
        assert_eq!(
            (read.preview.as_ref().unwrap().len(), read.bytes),
            (tools::RESULT_PREVIEW_BYTES, long.len() as u64)
        );

        let Some(ToolDisplay::Question { questions, answers }) = &call(&turn.blocks[6]).display else {
            panic!()
        };
        assert_eq!(questions.len(), 1);
        assert_eq!(answers.as_ref().unwrap()["Which?"], "B");

        let Some(ToolDisplay::Todo { items }) = &call(&turn.blocks[7]).display else {
            panic!()
        };
        assert_eq!(items.len(), 1);

        // A call with no result when the next turn began was interrupted.
        assert_eq!(call(&turn.blocks[8]).status, ToolStatus::Interrupted);
        assert_eq!(turn.meta.status, TurnStatus::Settled);
    }

    #[test]
    fn an_api_error_fails_the_turn() {
        let lines = vec![
            prompt("u1", "go", "2026-01-01T00:00:00.000Z"),
            json!({ "type": "assistant", "uuid": "e1", "isApiErrorMessage": true,
                    "message": { "id": "m1", "content": [{ "type": "text", "text": "API Error: overloaded" }] } }),
        ];
        let projector = project(&lines);
        let turn = &projector.turns()[0];
        assert_eq!(turn.meta.status, TurnStatus::Failed);
        assert!(matches!(&turn.blocks[1].content, BlockContent::Error { message } if message.contains("overloaded")));
    }

    #[test]
    fn an_interruption_ends_the_turn_it_interrupted() {
        let lines = vec![
            prompt("u1", "Go", "2026-01-01T00:00:00.000Z"),
            assistant(
                "a1",
                "m1",
                0,
                json!({ "type": "tool_use", "id": "t1", "name": "Bash", "input": {} }),
                json!(null),
            ),
            json!({ "type": "user", "uuid": "i1", "message": { "role": "user", "content": [{ "type": "text", "text": "[Request interrupted by user for tool use]" }] } }),
        ];
        let projector = project(&lines);
        let turn = &projector.turns()[0];
        assert_eq!(turn.meta.status, TurnStatus::Interrupted);
        let BlockContent::ToolCall(call) = &turn.blocks[1].content else {
            panic!()
        };
        assert_eq!(call.status, ToolStatus::Interrupted);
        assert!(matches!(&turn.blocks[2].content, BlockContent::Interrupt { text } if text == "Interrupted for tool use"));
    }

    #[test]
    fn queued_messages_compactions_and_notices_stay_in_their_turn() {
        let lines = vec![
            prompt("u1", "Go", "2026-01-01T00:00:00.000Z"),
            json!({ "type": "attachment", "uuid": "q1", "attachment": { "type": "queued_command", "prompt": "also this", "commandMode": "prompt" } }),
            json!({ "type": "system", "subtype": "compact_boundary", "uuid": "c1", "compactMetadata": { "trigger": "auto", "preTokens": 9000 } }),
            json!({ "type": "user", "uuid": "s1", "isCompactSummary": true, "message": { "content": "Summary." } }),
            json!({ "type": "system", "subtype": "informational", "uuid": "n1", "content": "Compacted while idle" }),
        ];
        let turns = project(&lines);
        let turn = &turns.turns()[0];
        assert_eq!(turns.turns().len(), 1);
        assert!(matches!(&turn.blocks[1].content, BlockContent::UserMessage { queued: true, text, .. } if text == "also this"));
        assert!(matches!(&turn.blocks[2].content,
            BlockContent::Compaction { trigger: CompactionTrigger::Auto, pre_tokens: Some(9000), summary: Some(s) } if s == "Summary."));
        assert!(matches!(
            &turn.blocks[3].content,
            BlockContent::Notice {
                source: NoticeSource::Informational,
                ..
            }
        ));
    }

    #[test]
    fn local_commands_are_turns_with_their_output() {
        let lines = vec![
            json!({ "type": "user", "uuid": "k0", "isMeta": true, "message": { "content": "<local-command-caveat>…</local-command-caveat>" } }),
            json!({ "type": "user", "uuid": "k1", "message": { "content": "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>haiku</command-args>" } }),
            json!({ "type": "user", "uuid": "k2", "message": { "content": "<local-command-stdout>Set model to Haiku</local-command-stdout>" } }),
        ];
        let turns = project(&lines);
        assert_eq!(turns.turns().len(), 1);
        assert!(matches!(&turns.turns()[0].blocks[0].content,
            BlockContent::LocalCommand { command, args: Some(a), output: Some(o) } if command == "/model" && a == "haiku" && o == "Set model to Haiku"));
    }

    #[test]
    fn a_task_notification_updates_the_call_that_started_it() {
        let lines = vec![
            prompt("u1", "Start it", "2026-01-01T00:00:00.000Z"),
            assistant(
                "a1",
                "m1",
                0,
                json!({ "type": "tool_use", "id": "t1", "name": "Agent", "input": { "description": "Look", "subagent_type": "Explore" } }),
                json!(null),
            ),
            result(
                "r1",
                "t1",
                "launched",
                json!({ "agentId": "ag1", "status": "async_launched", "isAsync": true }),
            ),
            json!({ "type": "system", "subtype": "turn_duration", "durationMs": 10, "uuid": "d1" }),
            json!({ "type": "user", "uuid": "n1", "message": { "content":
                "<task-notification>\n<task-id>ag1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n<summary>Done looking</summary>\n</task-notification>" } }),
        ];
        let mut projector = Projector::default();
        let mut last = Vec::new();
        for line in &lines {
            last = projector.push(line);
        }
        // The notification's turn is new, and the first turn's call and subagent list change with it.
        assert!(last.contains(&Change::Block(0, 1)));
        assert!(last.contains(&Change::Turn(0)));
        let turns = projector.turns();
        let BlockContent::ToolCall(call) = &turns[0].blocks[1].content else {
            panic!()
        };
        assert_eq!(call.task.as_ref().unwrap().status, "completed");
        assert_eq!(turns[0].meta.subagents[0].status.as_deref(), Some("completed"));
        assert!(matches!(&turns[1].blocks[0].content, BlockContent::TaskNotification { summary, .. } if summary == "Done looking"));
    }

    #[test]
    fn the_latest_turn_runs_only_while_the_runtime_says_so() {
        let lines = vec![
            prompt("u1", "Go", "2026-01-01T00:00:00.000Z"),
            assistant(
                "a1",
                "m1",
                0,
                json!({ "type": "tool_use", "id": "t1", "name": "Read", "input": { "file_path": "/a" } }),
                json!(null),
            ),
        ];
        let mut projector = project(&lines);
        assert_eq!(projector.turns()[0].meta.status, TurnStatus::Settled);
        projector.set_running(true);
        assert_eq!(projector.turns()[0].meta.status, TurnStatus::Running);
        let changes = projector.set_running(false);
        assert!(changes.contains(&Change::Block(0, 1)));
        let BlockContent::ToolCall(call) = &projector.turns()[0].blocks[1].content else {
            panic!()
        };
        assert_eq!(call.status, ToolStatus::Interrupted);
    }

    #[test]
    fn parses_timestamps() {
        assert_eq!(parse_timestamp("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_timestamp("2026-11-27T16:13:58.149Z"), Some(1_795_796_038_149));
        assert_eq!(parse_timestamp("2000-03-01T00:00:00Z"), Some(951_868_800_000));
    }
}
