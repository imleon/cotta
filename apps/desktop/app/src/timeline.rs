//! The session timeline: one virtual list of rows (blocks, and runs of tool calls folded into one).
use std::borrow::Cow;

use cotta_core::api::timeline::{Block, BlockContent, NoticeLevel, ToolCall, ToolDisplay, ToolResult, ToolStatus, Turn};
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
    match &s.timeline {
        Timeline::Empty => placeholder(k, if s.here().projects.is_empty() { "" } else { "Choose a session" }),
        Timeline::Loading => placeholder(k, "Loading…"),
        Timeline::Failed(error) => placeholder(k, error),
        Timeline::Ready(_) => list(s, k, x),
    }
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

fn group(turn: &Turn, start: usize, end: usize, key: &str, open: bool, k: &Kit) -> El {
    let mut names: Vec<(String, usize)> = Vec::new();
    let mut failed = 0;
    for b in &turn.blocks[start..end] {
        if let BlockContent::ToolCall(call) = &b.content {
            match names.iter_mut().find(|(n, _)| *n == call.tool_name) {
                Some((_, c)) => *c += 1,
                None => names.push((call.tool_name.clone(), 1)),
            }
            failed += (call.status == ToolStatus::Failed) as usize;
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

fn block_view(s: &App, turn: &Turn, block: &Block, key: &str, k: &Kit, x: &Extra) -> El {
    match &block.content {
        BlockContent::UserMessage {
            text: body,
            images,
            queued,
            ..
        } => {
            let mut bubble = col()
                .max_w(MAX_WIDTH * 0.85)
                .padding(12.0)
                .gap(8.0)
                .radius(k.radius.lg)
                .fill(x.user_bubble);
            if *queued {
                bubble = bubble.child(text("Sent while Claude worked").font(k.ty.small).color(k.c.text_faint));
            }
            bubble = bubble.child(text(body.clone()).font(k.ty.body).color(k.c.text_base).wrap().selectable(true));
            for r in images {
                if let Some(image) = image(s, &r.image_id, 240.0, k) {
                    bubble = bubble.child(image);
                }
            }
            row().w_full().pt(12.0).justify_end().child(bubble)
        }
        BlockContent::AssistantText { text: body, streaming } => {
            let k2 = k.clone();
            let (body, streaming) = (body.clone(), *streaming);
            // Unchanged text keeps its built subtree; a growing stream rebuilds only this row (Markdown reparses only
            // from its last top-level block).
            memo(format!("{key}/md"), (body.len(), streaming), move || {
                Markdown::new(body).streaming(streaming).selectable(true).build(&k2).w_full()
            })
        }
        BlockContent::Thinking {
            text: body,
            redacted,
            duration_ms,
            ..
        } => {
            let open = s.expanded.contains(key);
            let label = match (redacted, duration_ms) {
                (true, _) => "Thinking (redacted)".to_owned(),
                (false, Some(ms)) => format!("Thought for {}s", (*ms as f64 / 1000.0).round().max(1.0)),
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
        BlockContent::ToolCall(call) => tool(s, turn, call, key, k, x),
        BlockContent::LocalCommand { command, args, output } => {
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
        BlockContent::TaskNotification { summary, status, .. } => note(
            format!("Background task {}: {summary}", status.as_deref().unwrap_or("finished")),
            k.c.text_muted,
            k,
        ),
        BlockContent::PeerMessage { sender, content } => note(format!("{sender}: {content}"), k.c.text_muted, k),
        BlockContent::Compaction { summary, .. } => {
            let open = s.expanded.contains(key);
            let mut c = col().w_full().child(disclosure(key, "Context compacted", open, k));
            if open && let Some(summary) = summary {
                c = c.child(
                    text(summary.clone())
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
        BlockContent::Notice { level, text: body, .. } => {
            let color = match level {
                NoticeLevel::Error => x.failed,
                NoticeLevel::Warning | NoticeLevel::Info => k.c.text_muted,
            };
            note(body.clone(), color, k)
        }
        BlockContent::Interrupt { text: body } => note(body.clone(), x.failed, k),
        BlockContent::Error { message } => note(message.clone(), x.failed, k),
        BlockContent::Unknown { .. } => el(),
    }
}

fn tool(s: &App, turn: &Turn, call: &ToolCall, key: &str, k: &Kit, x: &Extra) -> El {
    let open = s.expanded.contains(key);
    let dot = match call.status {
        ToolStatus::Running => x.running,
        ToolStatus::Completed => x.success,
        ToolStatus::Failed => x.failed,
        ToolStatus::Interrupted => k.c.text_faint,
    };
    let key_owned = key.to_owned();
    // Keyed by the tool call's id, which scripts (e2e) know ahead.
    let header = row()
        .key(format!("tool:{}", call.tool_use_id))
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .items_center()
        .radius(k.radius.md)
        .hover_fill(k.c.hover)
        .press_fill(k.c.pressed)
        .child(el().size(7.0, 7.0).radius(3.5).fill(dot))
        .child(text(call.title.clone()).font(k.ty.small_medium).color(k.c.text_base))
        .child(
            text(call.subtitle.clone().unwrap_or_default())
                .font(k.ty.small)
                .color(k.c.text_muted)
                .truncate()
                .shrink(),
        )
        .on_press_tx(move |s: &mut App, tx: &mut Tx| s.toggle(&key_owned, tx));
    let mut c = col().w_full().child(header);
    if let Some(ToolDisplay::Question { questions, answers }) = &call.display {
        // What Claude asked, and what it was told, shown folded or not.
        let mut asked = col().w_full().pl(23.0).gap(4.0);
        for q in questions {
            asked = asked.child(text(q.question.clone()).font(k.ty.small).color(k.c.text_base).wrap());
            if let Some(answer) = answers.as_ref().and_then(|a| a.get(&q.question)).and_then(|a| a.as_str()) {
                asked = asked.child(text(format!("→ {answer}")).font(k.ty.small).color(k.c.text_muted).wrap());
            }
        }
        c = c.child(asked);
    }
    if !open {
        return c;
    }
    if call.file_mutation.is_some()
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
    if let Some(input) = tool_input(call, k) {
        c = c.child(input);
    }
    if let Some(result) = &call.result {
        c = c.child(result_view(s, turn, &call.tool_use_id, result, key, k, x));
    }
    c
}

/// What a tool was asked to do, as fits the tool; any other tool shows its input as JSON.
fn tool_input(call: &ToolCall, k: &Kit) -> Option<El> {
    let detail = |line: String| {
        text(line)
            .font(k.ty.small)
            .color(k.c.text_muted)
            .wrap_anywhere()
            .selectable(true)
            .pl(23.0)
            .py(2.0)
    };
    Some(match &call.display {
        Some(ToolDisplay::Bash { command, .. }) => code_box(&format!("$ {command}"), k),
        Some(ToolDisplay::Plan { plan }) => Markdown::new(plan.clone()).selectable(true).build(k).w_full().mt(4.0),
        Some(ToolDisplay::Edit { path, .. }) if call.file_mutation.is_none() => detail(path.clone()),
        Some(ToolDisplay::Edit { .. } | ToolDisplay::Question { .. }) => return None,
        Some(ToolDisplay::Skill { args, .. }) => code_box(args.as_deref().filter(|a| !a.is_empty())?, k),
        Some(ToolDisplay::Todo { items }) => {
            let mut list = col().w_full().pl(23.0).py(2.0).gap(2.0);
            for item in items {
                let (mark, color) = match item.status.as_str() {
                    "completed" => ("✓", k.c.text_faint),
                    "in_progress" => ("◐", k.c.text_base),
                    _ => ("○", k.c.text_muted),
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
        Some(ToolDisplay::Agent { subagent_type, prompt, .. }) => {
            let mut c = col().w_full().gap(2.0);
            if let Some(kind) = subagent_type {
                c = c.child(detail(format!("Agent type: {kind}")));
            }
            if let Some(prompt) = prompt.as_deref().filter(|p| !p.is_empty()) {
                c = c.child(code_box(prompt, k));
            }
            c
        }
        None => {
            if call.input.as_object().is_none_or(|input| input.is_empty()) {
                return None;
            }
            code_box(&serde_json::to_string_pretty(&call.input).unwrap_or_default(), k)
        }
    })
}

/// The text of a tool call's result as far as known: the whole text once read, else the timeline's preview.
fn result_text<'a>(s: &'a App, key: &str) -> Option<&'a str> {
    if let Some(FullResult::Ready(text)) = s.results.get(key) {
        return Some(text);
    }
    s.turns().iter().flat_map(|t| &t.blocks).find_map(|b| match &b.content {
        BlockContent::ToolCall(call) if b.id == key => call.result.as_ref()?.preview.as_deref(),
        _ => None,
    })
}

fn result_view(s: &App, turn: &Turn, tool_use_id: &str, result: &ToolResult, key: &str, k: &Kit, x: &Extra) -> El {
    let mut c = col().w_full();
    let (failed, cut) = (result.is_error, result.truncated);
    if failed {
        c = c.child(text("Error").font(k.ty.small_medium).color(x.failed).pl(23.0).pt(4.0));
    }
    if let Some(body) = result.preview.as_deref().filter(|b| !b.is_empty()) {
        let whole = s.whole.contains(key);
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
        let more = if !whole && (hidden > 0 || cut) {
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
        }
        if let Some(label) = more {
            let (target, turn_id, use_id) = (key.to_owned(), turn.meta.turn_id.clone(), tool_use_id.to_owned());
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
    for r in &result.images {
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
