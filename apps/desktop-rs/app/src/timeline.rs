//! The session timeline: one virtual list of rows (blocks, and runs of tool calls folded into one).
use std::borrow::Cow;

use cotta_core::api::{TimelineBlockV2, TimelineBlockV2Status as ToolStatus, TodoItemStatus, ToolDisplay, ToolResult, TurnV2};
use rune::{El, GrowthSpec, ScrollSpec, Tx, col, el, memo, row, text};
use rune_kit::diff::DiffView;
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Markdown};

use crate::state::{App, FullResult, Row, Timeline};
use crate::theme::Extra;

const MAX_WIDTH: f32 = 820.0;
/// A result's head, shown until "Show all".
const HEAD_LINES: usize = 40;
/// Past this a whole result is not drawn (Copy still copies all of it).
const WHOLE_LINES: usize = 5000;

pub fn view(s: &App, k: &Kit, x: &Extra) -> El {
    if let Some(view) = s.subagents.last() {
        return match &view.turns {
            None => placeholder(k, "Loading…"),
            Some(Err(error)) => placeholder(k, error),
            Some(Ok(turns)) if turns.is_empty() => placeholder(k, "This subagent hasn't written anything yet."),
            Some(Ok(_)) => list(s, k, x),
        };
    }
    match &s.timeline {
        Timeline::Empty => placeholder(k, if s.here().projects.is_empty() { "" } else { "Choose a session" }),
        Timeline::Loading => placeholder(k, "Loading…"),
        Timeline::Failed(error) => placeholder(k, error),
        Timeline::Ready(_) => list(s, k, x),
    }
}

/// Above a subagent's turns: the way back, and which subagent this is.
pub fn subagent_bar(s: &App, k: &Kit) -> El {
    let path: Vec<&str> = s.subagents.iter().map(|v| v.title.as_str()).collect();
    let back = if s.subagents.len() > 1 {
        "Back to the subagent"
    } else {
        "Back to the session"
    };
    row()
        .key("subagent-bar")
        .w_full()
        .px(16.0)
        .py(6.0)
        .gap(10.0)
        .items_center()
        .border_sides([0.0, 0.0, 1.0, 0.0], k.c.border_weak)
        .child(
            Button::new(format!("‹ {back}"))
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .help("Esc")
                .on_press(|s: &mut App| s.close_subagent())
                .build(k)
                .key("subagent-back"),
        )
        .child(
            text(format!("Subagent: {}", path.join(" › ")))
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate()
                .shrink(),
        )
}

pub fn placeholder(k: &Kit, msg: &str) -> El {
    col().grow(1.0).min_h(0.0).center().px(32.0).child(
        text(msg.to_owned())
            .font(k.ty.body)
            .color(k.c.text_muted)
            .wrap()
            .align(rune::Align::Center),
    )
}

fn list(s: &App, k: &Kit, x: &Extra) -> El {
    let (kit, extra) = (k.clone(), Extra { ..*x });
    col()
        .key("timeline-scroll")
        .grow(1.0)
        .min_h(0.0)
        .w_full()
        .scroll(ScrollSpec { stick_bottom: true })
        .child(
            col()
                .key("timeline-rows")
                .w_full()
                .py(16.0)
                .growth(GrowthSpec::default())
                .virtual_rows(
                    s.rows.len(),
                    56.0,
                    |s: &App, i| Cow::Borrowed(s.rows[i].key()),
                    move |s: &App, i| row_view(s, &s.rows[i], &kit, &extra),
                ),
        )
}

/// Centres a row in a readable column.
fn frame(key: &str, child: El) -> El {
    row()
        .key(key.to_owned())
        .w_full()
        .px(24.0)
        .justify_center()
        .child(col().w_full().max_w(MAX_WIDTH).py(4.0).child(child))
}

fn row_view(s: &App, r: &Row, k: &Kit, x: &Extra) -> El {
    let turns = s.turns();
    match r {
        Row::Older => frame(
            "older",
            row().w_full().justify_center().child(
                Button::new(if s.loading_older { "Loading…" } else { "Show earlier turns" })
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| crate::bridge::load_older(s))
                    .build(k),
            ),
        ),
        Row::Group { t, start, end, key } => frame(key, group(&turns[*t], *start, *end, key, s.expanded.contains(key), k)),
        Row::Block { t, b, key } => frame(key, block_view(s, &turns[*t], &turns[*t].blocks[*b], key, k, x)),
    }
}

fn group(turn: &TurnV2, start: usize, end: usize, key: &str, open: bool, k: &Kit) -> El {
    let mut names: Vec<(String, usize)> = Vec::new();
    let mut failed = 0;
    for b in &turn.blocks[start..end] {
        if let TimelineBlockV2::ToolCall { tool_name, status, .. } = b {
            match names.iter_mut().find(|(n, _)| n == tool_name) {
                Some((_, c)) => *c += 1,
                None => names.push((tool_name.clone(), 1)),
            }
            failed += (*status == ToolStatus::Failed) as usize;
        }
    }
    let summary = names
        .iter()
        .map(|(n, c)| if *c > 1 { format!("{n} ×{c}") } else { n.clone() })
        .collect::<Vec<_>>()
        .join(" · ");
    let label = format!(
        "{} tool calls  ·  {summary}{}",
        end - start,
        if failed > 0 {
            format!("  ·  {failed} failed")
        } else {
            String::new()
        }
    );
    disclosure(key, &label, open, k)
}

fn disclosure(key: &str, label: &str, open: bool, k: &Kit) -> El {
    let key_owned = key.to_owned();
    row()
        .key(format!("{key}/toggle"))
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(k.radius.md)
        .hover_fill(k.c.hover)
        .press_fill(k.c.pressed)
        .child(text(if open { "▾" } else { "▸" }).font(k.ty.small).color(k.c.text_faint))
        .child(text(label.to_owned()).font(k.ty.small).color(k.c.text_muted).truncate().shrink())
        .on_press_tx(move |s: &mut App, tx: &mut Tx| s.toggle(&key_owned, tx))
}

fn image(s: &App, id: &str, width: f32, k: &Kit) -> Option<El> {
    let image = s.images.get(id)?.as_ref()?;
    Some(el().w(width).mt(4.0).radius(k.radius.md).pixels(image.pixels()))
}

fn note(body: String, color: rune::Color, k: &Kit) -> El {
    text(body).font(k.ty.small).color(color).wrap()
}

fn block_view(s: &App, turn: &TurnV2, block: &TimelineBlockV2, key: &str, k: &Kit, x: &Extra) -> El {
    match block {
        TimelineBlockV2::UserMessage { text: body, images, .. } => {
            let mut bubble = col()
                .max_w(MAX_WIDTH * 0.85)
                .padding(12.0)
                .gap(8.0)
                .radius(k.radius.lg)
                .fill(x.user_bubble);
            bubble = bubble.child(text(body.clone()).font(k.ty.body).color(k.c.text_base).wrap().selectable(true));
            for r in images {
                if let Some(image) = image(s, &r.image_id, 240.0, k) {
                    bubble = bubble.child(image);
                }
            }
            row().w_full().pt(12.0).justify_end().child(bubble)
        }
        TimelineBlockV2::AssistantText { text: body, streaming, .. } => {
            let k2 = k.clone();
            let (body, streaming) = (body.clone(), streaming.unwrap_or(false));
            // Unchanged text keeps its built subtree; a growing stream rebuilds only this row (Markdown reparses only
            // from its last top-level block).
            memo(format!("{key}/md"), (body.len(), streaming), move || {
                Markdown::new(body).streaming(streaming).selectable(true).build(&k2).w_full()
            })
        }
        TimelineBlockV2::Thinking {
            text: body,
            redacted,
            duration_ms,
            ..
        } => {
            let open = s.expanded.contains(key);
            let label = match (redacted.unwrap_or(false), duration_ms) {
                (true, _) => "Thinking (redacted)".to_owned(),
                (false, Some(ms)) => format!("Thought for {}s", (ms / 1000.0).round().max(1.0)),
                (false, None) => "Thinking".to_owned(),
            };
            let mut c = col().w_full().child(disclosure(key, &label, open, k));
            if open && let Some(body) = body {
                c = c.child(
                    text(body.clone())
                        .font(k.ty.small)
                        .color(k.c.text_muted)
                        .wrap()
                        .selectable(true)
                        .pl(24.0)
                        .py(4.0),
                );
            }
            c
        }
        TimelineBlockV2::ToolCall { .. } => tool(s, turn, block, key, k, x),
        TimelineBlockV2::AskUserQuestion { questions, answers, .. } => {
            let mut c = col()
                .w_full()
                .padding(12.0)
                .gap(6.0)
                .radius(k.radius.md)
                .border(1.0, k.c.border_base)
                .child(text("Claude asked").font(k.ty.small_medium).color(k.c.text_muted));
            for q in questions {
                c = c.child(text(q.question.clone()).font(k.ty.body).color(k.c.text_base).wrap());
                if let Some(answer) = answers.get(&q.question) {
                    c = c.child(text(format!("→ {answer}")).font(k.ty.small).color(k.c.text_muted).wrap());
                }
            }
            c
        }
        TimelineBlockV2::LocalCommand { command, args, output, .. } => {
            let line = format!("{command}{}", args.as_deref().map(|a| format!(" {a}")).unwrap_or_default());
            let mut c = col()
                .w_full()
                .gap(2.0)
                .child(text(line).font(k.ty.small_medium).color(k.c.text_muted));
            if let Some(output) = output.as_deref().filter(|o| !o.trim().is_empty()) {
                c = c.child(code_box(output, k));
            }
            c
        }
        TimelineBlockV2::TaskNotification { summary, status, .. } => note(
            format!("Background task {}: {summary}", status.as_deref().unwrap_or("finished")),
            k.c.text_muted,
            k,
        ),
        TimelineBlockV2::PeerMessage { sender, content, .. } => note(format!("{sender}: {content}"), k.c.text_muted, k),
        TimelineBlockV2::SkillMeta { .. } => el(),
        TimelineBlockV2::Interrupt { text: body, .. } => note(body.clone(), x.failed, k),
        TimelineBlockV2::Error { message, .. } => note(message.clone(), x.failed, k),
        TimelineBlockV2::Unknown { .. } => el(),
    }
}

fn short_path(path: &str) -> String {
    let parts: Vec<&str> = path.rsplit('/').take(3).collect();
    parts.into_iter().rev().collect::<Vec<_>>().join("/")
}

fn tool_summary(display: &ToolDisplay) -> String {
    match display {
        ToolDisplay::Bash { command, description, .. } => description
            .clone()
            .unwrap_or_else(|| command.lines().next().unwrap_or("").to_owned()),
        ToolDisplay::Edit { path, .. } | ToolDisplay::Read { path, .. } => short_path(path),
        ToolDisplay::Search { pattern, .. } => pattern.clone(),
        ToolDisplay::Agent { description, .. } => description.clone().unwrap_or_default(),
        ToolDisplay::Web { url, query, .. } => url.clone().or(query.clone()).unwrap_or_default(),
        ToolDisplay::Skill { skill, .. } => skill.clone(),
        ToolDisplay::Plan { .. } => "Plan".to_owned(),
        ToolDisplay::Todo { items } => format!("{} items", items.len()),
        ToolDisplay::Generic => String::new(),
    }
}

fn tool(s: &App, turn: &TurnV2, block: &TimelineBlockV2, key: &str, k: &Kit, x: &Extra) -> El {
    let TimelineBlockV2::ToolCall {
        tool_name,
        tool_use_id,
        status,
        display,
        input,
        file_mutation,
        result,
        subagent,
        ..
    } = block
    else {
        return el();
    };
    let open = s.expanded.contains(key);
    let dot = match status {
        ToolStatus::Running => x.running,
        ToolStatus::Completed => x.success,
        ToolStatus::Failed => x.failed,
        ToolStatus::Interrupted => k.c.text_faint,
    };
    let key_owned = key.to_owned();
    // Keyed by the tool call's id, which scripts (e2e) know ahead.
    let header = row()
        .key(format!("tool:{tool_use_id}"))
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(k.radius.md)
        .hover_fill(k.c.hover)
        .press_fill(k.c.pressed)
        .child(el().size(7.0, 7.0).radius(3.5).fill(dot))
        .child(text(tool_name.clone()).font(k.ty.small_medium).color(k.c.text_base))
        .child(
            text(tool_summary(display))
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate()
                .shrink(),
        )
        .on_press_tx(move |s: &mut App, tx: &mut Tx| s.toggle(&key_owned, tx));
    let mut c = col().w_full().child(header);
    // A subagent opens from its call, folded or not.
    if let Some(agent) = subagent {
        let (turn_id, agent_id) = (turn.turn_id.clone(), agent.agent_id.clone());
        let title = match display {
            ToolDisplay::Agent { description, .. } => description.clone().unwrap_or_else(|| "Subagent".to_owned()),
            _ => "Subagent".to_owned(),
        };
        let mut line = row().w_full().pl(23.0).gap(8.0).items_center().child(
            Button::new("Open subagent")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.open_subagent(turn_id.clone(), agent_id.clone(), title.clone()))
                .build(k)
                .key(format!("subagent:{}", agent.agent_id)),
        );
        if let Some(state) = agent.status.as_deref() {
            line = line.child(text(state.replace('_', " ")).font(k.ty.small).color(k.c.text_faint));
        }
        c = c.child(line);
    }
    if !open {
        return c;
    }
    if file_mutation.is_some()
        && let Some(diff) = s.diffs.get(key)
    {
        let (a, b) = (key.to_owned(), key.to_owned());
        let lines = diff.files().iter().map(|f| f.additions() + f.deletions()).sum::<usize>();
        let height = ((lines as f32 + 3.0) * 20.0).clamp(80.0, 420.0);
        let view = DiffView::new(move |s: &App| &s.diffs[&a], move |s: &mut App| s.diffs.get_mut(&b).expect("diff"))
            .key(format!("{key}/diff"))
            .build(s, k);
        c = c.child(
            col()
                .w_full()
                .h(height)
                .mt(4.0)
                .radius(k.radius.md)
                .clip_rounded(k.radius.md)
                .border(1.0, k.c.border_weak)
                .child(view),
        );
    }
    if let Some(input) = tool_input(display, input, file_mutation.is_some(), k) {
        c = c.child(input);
    }
    if let Some(result) = result {
        c = c.child(result_view(s, turn, tool_use_id, result, key, k, x));
    }
    c
}

/// What a tool was asked to do, as fits the tool; any other tool shows its input as JSON.
fn tool_input(display: &ToolDisplay, input: &serde_json::Map<String, serde_json::Value>, has_diff: bool, k: &Kit) -> Option<El> {
    let detail = |line: String| {
        text(line)
            .font(k.ty.small)
            .color(k.c.text_muted)
            .wrap_anywhere()
            .selectable(true)
            .pl(23.0)
            .py(2.0)
    };
    Some(match display {
        ToolDisplay::Bash { command, .. } => code_box(&format!("$ {command}"), k),
        ToolDisplay::Plan { plan } => Markdown::new(plan.clone()).selectable(true).build(k).w_full().mt(4.0),
        ToolDisplay::Read { path, offset, limit } => {
            let range = match (offset, limit) {
                (Some(o), Some(l)) => format!("  ·  lines {}–{}", *o as i64, (*o + *l) as i64 - 1),
                (Some(o), None) => format!("  ·  from line {}", *o as i64),
                (None, Some(l)) => format!("  ·  first {} lines", *l as i64),
                (None, None) => String::new(),
            };
            detail(format!("{path}{range}"))
        }
        ToolDisplay::Edit { path, .. } if !has_diff => detail(path.clone()),
        ToolDisplay::Edit { .. } => return None,
        ToolDisplay::Search { pattern, path, .. } => detail(match path {
            Some(path) => format!("{pattern}  in {path}"),
            None => pattern.clone(),
        }),
        ToolDisplay::Web { url, query, .. } => detail(url.clone().or(query.clone()).unwrap_or_default()),
        ToolDisplay::Skill { args, .. } => code_box(args.as_deref().filter(|a| !a.is_empty())?, k),
        ToolDisplay::Todo { items } => {
            let mut list = col().w_full().pl(23.0).py(2.0).gap(2.0);
            for item in items {
                let (mark, color) = match item.status {
                    TodoItemStatus::Completed => ("✓", k.c.text_faint),
                    TodoItemStatus::InProgress => ("◐", k.c.text_base),
                    TodoItemStatus::Pending => ("○", k.c.text_muted),
                };
                list = list.child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .child(text(mark).font(k.ty.small).color(color))
                        .child(text(item.content.clone()).font(k.ty.small).color(color).wrap().shrink()),
                );
            }
            list
        }
        ToolDisplay::Agent { subagent_type, prompt, .. } => {
            let mut c = col().w_full().gap(2.0);
            if let Some(kind) = subagent_type {
                c = c.child(detail(format!("Agent type: {kind}")));
            }
            if let Some(prompt) = prompt.as_deref().filter(|p| !p.is_empty()) {
                c = c.child(code_box(prompt, k));
            }
            c
        }
        ToolDisplay::Generic => {
            if input.is_empty() {
                return None;
            }
            code_box(&serde_json::to_string_pretty(input).unwrap_or_default(), k)
        }
    })
}

/// The text of a tool call's result as far as known: the whole text once read, else the timeline's.
fn result_text<'a>(s: &'a App, key: &str) -> Option<&'a str> {
    if let Some(FullResult::Ready(text)) = s.results.get(key) {
        return Some(text);
    }
    s.turns().iter().flat_map(|t| &t.blocks).find_map(|b| match b {
        TimelineBlockV2::ToolCall {
            id,
            result: Some(ToolResult { text: Some(text), .. }),
            ..
        } if id == key => Some(text.as_str()),
        _ => None,
    })
}

fn result_view(s: &App, turn: &TurnV2, tool_use_id: &str, result: &ToolResult, key: &str, k: &Kit, x: &Extra) -> El {
    let ToolResult {
        text: body,
        images,
        truncated,
        is_error,
    } = result;
    let mut c = col().w_full();
    let failed = is_error.unwrap_or(false);
    let cut = truncated.unwrap_or(false);
    if failed {
        c = c.child(text("Error").font(k.ty.small_medium).color(x.failed).pl(23.0).pt(4.0));
    }
    if let Some(body) = body.as_deref().filter(|b| !b.is_empty()) {
        let whole = s.whole.contains(key);
        // A subagent's results can't be read whole: the machine reads them from the session's transcript.
        let can_read = s.subagents.is_empty();
        let shown: &str = match (whole, s.results.get(key)) {
            (true, Some(FullResult::Ready(text))) => text,
            _ => body,
        };
        let lines = shown.lines().count();
        let limit = if whole { WHOLE_LINES } else { HEAD_LINES };
        let head: String = shown.lines().take(limit).collect::<Vec<_>>().join("\n");
        let height = whole.then(|| ((lines.min(limit) as f32) * 17.0 + 24.0).min(480.0));
        c = c.child(result_box(&head, failed, height, key, k, x));
        let mut foot = row().w_full().pl(12.0).pt(2.0).gap(10.0).items_center();
        let hidden = lines.saturating_sub(limit);
        let more = if !whole && (hidden > 0 || (cut && can_read)) {
            Some(if cut {
                "Show the whole result".to_owned()
            } else {
                format!("Show all {lines} lines")
            })
        } else {
            None
        };
        match (whole, s.results.get(key)) {
            (true, Some(FullResult::Loading)) => {
                foot = foot.child(text("Reading the whole result…").font(k.ty.small).color(k.c.text_faint))
            }
            (true, Some(FullResult::Failed(error))) => foot = foot.child(text(error.clone()).font(k.ty.small).color(x.failed)),
            _ => {}
        }
        if whole && hidden > 0 {
            foot = foot.child(
                text(format!("{hidden} more lines not shown"))
                    .font(k.ty.small)
                    .color(k.c.text_faint),
            );
        } else if !whole && cut && !can_read {
            foot = foot.child(text("Cut by the machine").font(k.ty.small).color(k.c.text_faint));
        }
        if let Some(label) = more {
            let (target, turn_id, use_id) = (key.to_owned(), turn.turn_id.clone(), tool_use_id.to_owned());
            foot = foot.child(
                Button::new(label)
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| s.show_whole_result(&target, &turn_id, &use_id, cut))
                    .build(k)
                    .key(format!("whole:{tool_use_id}")),
            );
        }
        if whole {
            let (a, b) = (key.to_owned(), key.to_owned());
            foot = foot.child(
                Button::new("Show less")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut App| {
                        s.whole.remove(&a);
                    })
                    .build(k)
                    .key(format!("{b}/less")),
            );
        }
        let copy = key.to_owned();
        foot = foot.child(
            Button::new("Copy")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut App, tx: &mut Tx| {
                    if let Some(text) = result_text(s, &copy) {
                        tx.copy(text.to_owned());
                    }
                })
                .build(k)
                .key(format!("{key}/copy")),
        );
        c = c.child(foot);
    }
    for r in images {
        if let Some(image) = image(s, &r.image_id, 320.0, k) {
            c = c.child(image);
        }
    }
    c
}

/// A result's text; a whole one scrolls inside a box of at most `height`.
fn result_box(body: &str, failed: bool, height: Option<f32>, key: &str, k: &Kit, x: &Extra) -> El {
    let content = text(body.to_owned())
        .font(rune::TextStyle { size: 12.0, ..k.ty.mono })
        .color(if failed { x.failed } else { k.c.text_base })
        .wrap_anywhere()
        .selectable(true);
    let mut b = col().w_full().mt(4.0).padding(10.0).radius(k.radius.md).fill(k.c.layer_01);
    if let Some(height) = height {
        b = b.key(format!("{key}/scroll")).h(height).scroll(ScrollSpec { stick_bottom: false });
    }
    b.child(content)
}

fn code_box(body: &str, k: &Kit) -> El {
    col().w_full().mt(4.0).padding(10.0).radius(k.radius.md).fill(k.c.layer_01).child(
        text(body.to_owned())
            .font(rune::TextStyle { size: 12.0, ..k.ty.mono })
            .color(k.c.text_base)
            .wrap_anywhere()
            .selectable(true),
    )
}
