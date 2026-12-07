//! How a tool call is shown (daemon-api.md §4.1, decisions 8, 11, 12): a title and subtitle for every tool, a special
//! display only for those rendered in their own way, a preview of the result, and the file change an edit made.
use cotta_protocol::timeline::{
    EditTool, FileMutation, FileMutationKind, ImageRef, PatchHunk, QuestionItem, QuestionOption, SubagentSummary, TodoItem, ToolDisplay,
    ToolResult,
};
use serde_json::Value;

/// How much of a result is inlined; the rest is read from `blocks/:blockId/result`.
pub const RESULT_PREVIEW_BYTES: usize = 4096;

/// Claude Code's own bookkeeping tools: not shown (TodoWrite is, as a todo list).
pub fn hidden(name: &str) -> bool {
    matches!(name, "TaskCreate" | "TaskUpdate" | "TaskGet" | "TaskList" | "ListAgents")
}

fn text(input: &Value, key: &str) -> Option<String> {
    input[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// One line, at most `max` characters.
fn line(value: &str, max: usize) -> String {
    let first = value.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    if first.chars().count() > max {
        format!("{}…", first.chars().take(max - 1).collect::<String>())
    } else {
        first.to_owned()
    }
}

/// The display for tools shown in their own way; none for the rest (they show their title).
pub fn display(name: &str, input: &Value) -> Option<ToolDisplay> {
    Some(match name {
        "Bash" => ToolDisplay::Bash {
            command: text(input, "command").unwrap_or_default(),
            description: text(input, "description"),
            background: input["run_in_background"] == true,
        },
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => ToolDisplay::Edit {
            tool: match name {
                "Edit" => EditTool::Edit,
                "Write" => EditTool::Write,
                "MultiEdit" => EditTool::MultiEdit,
                _ => EditTool::NotebookEdit,
            },
            path: text(input, "file_path").or_else(|| text(input, "notebook_path"))?,
        },
        "TodoWrite" => ToolDisplay::Todo {
            items: input["todos"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| {
                    Some(TodoItem {
                        content: item["content"].as_str()?.to_owned(),
                        status: match item["status"].as_str() {
                            Some(s @ ("in_progress" | "completed")) => s.to_owned(),
                            _ => "pending".to_owned(),
                        },
                        active_form: text(item, "activeForm"),
                    })
                })
                .collect(),
        },
        "ExitPlanMode" => ToolDisplay::Plan {
            plan: text(input, "plan")?,
        },
        "AskUserQuestion" => ToolDisplay::Question {
            questions: questions(&input["questions"]),
            answers: None,
        },
        "Agent" | "Task" => ToolDisplay::Agent {
            description: text(input, "description"),
            subagent_type: text(input, "subagent_type"),
            prompt: text(input, "prompt"),
        },
        "Skill" => ToolDisplay::Skill {
            skill: text(input, "skill")?,
            args: text(input, "args"),
            content: None,
        },
        _ => return None,
    })
}

fn questions(value: &Value) -> Vec<QuestionItem> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(QuestionItem {
                question: item["question"].as_str()?.to_owned(),
                header: text(item, "header"),
                multi_select: item["multiSelect"] == true,
                options: item["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| {
                        Some(QuestionOption {
                            label: o["label"].as_str()?.to_owned(),
                            description: text(o, "description"),
                        })
                    })
                    .collect(),
            })
        })
        .collect()
}

/// A title and subtitle for any tool, so every call reads the same way.
pub fn title(name: &str, input: &Value) -> (String, Option<String>) {
    let first = |keys: &[&str]| keys.iter().find_map(|k| text(input, k)).map(|v| line(&v, 160));
    let subtitle = match name {
        "Bash" => first(&["description", "command"]),
        "Read" | "Edit" | "Write" | "MultiEdit" => first(&["file_path"]),
        "NotebookEdit" => first(&["notebook_path"]),
        "Grep" | "Glob" => first(&["pattern"]).map(|p| match text(input, "path") {
            Some(path) => format!("{p} in {path}"),
            None => p,
        }),
        "WebFetch" => first(&["url"]),
        "WebSearch" => first(&["query"]),
        "Agent" | "Task" => first(&["description", "subagent_type"]),
        "Skill" => first(&["skill"]),
        "TodoWrite" => input["todos"].as_array().map(|t| format!("{} items", t.len())),
        "AskUserQuestion" => input["questions"][0]["question"].as_str().map(|q| line(q, 160)),
        "ExitPlanMode" => None,
        _ => input
            .as_object()
            .and_then(|o| o.values().find_map(|v| v.as_str().filter(|s| !s.trim().is_empty())))
            .map(|v| line(v, 160)),
    };
    let title = match name {
        "Agent" | "Task" => "Agent".to_owned(),
        "TodoWrite" => "Todo".to_owned(),
        "AskUserQuestion" => "Question".to_owned(),
        "ExitPlanMode" => "Plan".to_owned(),
        _ => match name.strip_prefix("mcp__").and_then(|rest| rest.split_once("__")) {
            Some((server, tool)) => format!("mcp: {server} · {tool}"),
            None => name.to_owned(),
        },
    };
    (title, subtitle)
}

/// The whole text of a tool result, and its images.
pub fn result_text(content: &Value, image_prefix: &str) -> (Option<String>, Vec<ImageRef>) {
    if let Some(text) = content.as_str() {
        return (Some(text.to_owned()), Vec::new());
    }
    let mut texts = Vec::new();
    let mut images = Vec::new();
    for (i, part) in content.as_array().into_iter().flatten().enumerate() {
        match part["type"].as_str() {
            Some("text") => texts.extend(part["text"].as_str().map(str::to_owned)),
            Some("image") => images.push(ImageRef {
                image_id: format!("{image_prefix}:{i}"),
                media_type: part["source"]["media_type"].as_str().unwrap_or("image/png").to_owned(),
            }),
            _ => {}
        }
    }
    ((!texts.is_empty()).then(|| texts.join("\n")), images)
}

/// The result as the timeline carries it: a preview, its size, and whether it failed.
pub fn result(content: &Value, is_error: bool, image_prefix: &str) -> ToolResult {
    let (text, images) = result_text(content, image_prefix);
    let text = text.unwrap_or_default();
    let truncated = text.len() > RESULT_PREVIEW_BYTES;
    let preview = if truncated {
        let mut end = RESULT_PREVIEW_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text[..end].to_owned()
    } else {
        text.clone()
    };
    ToolResult {
        preview: (!preview.is_empty()).then_some(preview),
        bytes: text.len() as u64,
        lines: if text.is_empty() { 0 } else { text.lines().count() as u64 },
        truncated,
        is_error,
        images,
    }
}

/// The change an Edit, Write or MultiEdit made, from what Claude Code recorded with the result.
pub fn file_mutation(name: &str, input: &Value, output: &Value) -> Option<FileMutation> {
    if !matches!(name, "Edit" | "Write" | "MultiEdit") {
        return None;
    }
    let path = output["filePath"].as_str().or_else(|| input["file_path"].as_str())?.to_owned();
    let hunks: Vec<PatchHunk> = output["structuredPatch"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|h| {
            Some(PatchHunk {
                old_start: h["oldStart"].as_u64()?,
                old_lines: h["oldLines"].as_u64()?,
                new_start: h["newStart"].as_u64()?,
                new_lines: h["newLines"].as_u64()?,
                lines: h["lines"]
                    .as_array()?
                    .iter()
                    .filter_map(|l| l.as_str().map(str::to_owned))
                    .collect(),
            })
        })
        .collect();
    let kind = match output["type"].as_str() {
        Some("create") => FileMutationKind::Create,
        Some("update") => FileMutationKind::Overwrite,
        _ if output["structuredPatch"].is_array() => FileMutationKind::Update,
        _ => return None,
    };
    Some(FileMutation {
        kind,
        path,
        hunks,
        content: (kind == FileMutationKind::Create)
            .then(|| output["content"].as_str().map(str::to_owned))
            .flatten(),
    })
}

/// A subagent as its Agent call reports it.
pub fn subagent(input: &Value, output: &Value) -> Option<SubagentSummary> {
    Some(SubagentSummary {
        agent_id: output["agentId"].as_str()?.to_owned(),
        subagent_type: text(input, "subagent_type"),
        description: text(input, "description").or_else(|| text(output, "description")),
        status: text(output, "status"),
        tool_uses: output["totalToolUseCount"].as_u64(),
        tokens: output["totalTokens"].as_u64(),
        duration_ms: output["totalDurationMs"].as_u64(),
        fork: output["builtInFork"] == true,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn titles_any_tool() {
        assert_eq!(
            title("Bash", &json!({ "command": "cargo test", "description": "Run the tests" })),
            ("Bash".into(), Some("Run the tests".into()))
        );
        assert_eq!(
            title("mcp__linear__create_issue", &json!({ "title": "Fix it\nmore" })),
            ("mcp: linear · create_issue".into(), Some("Fix it".into()))
        );
        assert_eq!(
            title("Grep", &json!({ "pattern": "fn main", "path": "src" })).1.as_deref(),
            Some("fn main in src")
        );
        assert!(display("Read", &json!({ "file_path": "/a" })).is_none());
    }

    #[test]
    fn previews_long_results_on_a_character_boundary() {
        let long = "é".repeat(RESULT_PREVIEW_BYTES);
        let result = result(&json!(long), false, "x");
        assert!(result.truncated);
        assert_eq!(result.bytes, (RESULT_PREVIEW_BYTES * 2) as u64);
        assert!(result.preview.unwrap().len() <= RESULT_PREVIEW_BYTES);
        let parts = json!([{ "type": "text", "text": "a\nb" }, { "type": "image", "source": { "media_type": "image/jpeg" } }]);
        let result = super::result(&parts, true, "t1");
        assert_eq!((result.lines, result.is_error), (2, true));
        assert_eq!(result.images[0].image_id, "t1:1");
    }

    #[test]
    fn reads_file_changes() {
        let created = file_mutation(
            "Write",
            &json!({}),
            &json!({ "type": "create", "filePath": "/a", "content": "x", "structuredPatch": [] }),
        )
        .unwrap();
        assert_eq!((created.kind, created.content.as_deref()), (FileMutationKind::Create, Some("x")));
        let patch = json!({ "filePath": "/a", "structuredPatch": [{ "oldStart": 1, "oldLines": 1, "newStart": 1, "newLines": 1, "lines": ["-a", "+b"] }] });
        let edited = file_mutation("Edit", &json!({}), &patch).unwrap();
        assert_eq!((edited.kind, edited.hunks[0].lines.len()), (FileMutationKind::Update, 2));
    }
}
