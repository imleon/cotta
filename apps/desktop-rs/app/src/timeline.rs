//! The session timeline: one virtual list of rows (blocks, and runs of tool calls folded into one).
use std::borrow::Cow;

use cotta_core::api::{TimelineBlockV2, TimelineBlockV2Status as ToolStatus, ToolDisplay, ToolResult, TurnV2};
use rune::{El, GrowthSpec, ScrollSpec, Tx, col, el, memo, row, text};
use rune_kit::diff::DiffView;
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, Markdown};

use crate::state::{App, Row, Timeline};
use crate::theme::Extra;

const MAX_WIDTH: f32 = 820.0;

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
        Row::Block { t, b, key } => frame(key, block_view(s, &turns[*t].blocks[*b], key, k, x)),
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

fn block_view(s: &App, block: &TimelineBlockV2, key: &str, k: &Kit, x: &Extra) -> El {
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
        TimelineBlockV2::ToolCall { .. } => tool(s, block, key, k, x),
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

fn tool(s: &App, block: &TimelineBlockV2, key: &str, k: &Kit, x: &Extra) -> El {
    let TimelineBlockV2::ToolCall {
        tool_name,
        status,
        display,
        file_mutation,
        result,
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
    let header = row()
        .key(format!("{key}/toggle"))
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
    match display {
        ToolDisplay::Bash { command, .. } => c = c.child(code_box(&format!("$ {command}"), k)),
        ToolDisplay::Plan { plan } => c = c.child(Markdown::new(plan.clone()).selectable(true).build(k).w_full().mt(4.0)),
        _ => {}
    }
    if let Some(ToolResult {
        text: body,
        images,
        truncated,
        ..
    }) = result
    {
        if let Some(body) = body.as_deref().filter(|b| !b.is_empty()) {
            // Long results show their head; the whole text is one request away (blocks/:id/result).
            let head: String = body.lines().take(40).collect::<Vec<_>>().join("\n");
            let more = body.lines().count().saturating_sub(40);
            c = c.child(code_box(&head, k));
            if more > 0 || truncated.unwrap_or(false) {
                c = c.child(
                    text(if more > 0 {
                        format!("… {more} more lines")
                    } else {
                        "… cut".to_owned()
                    })
                    .font(k.ty.small)
                    .color(k.c.text_faint)
                    .pl(12.0),
                );
            }
        }
        for r in images {
            if let Some(image) = image(s, &r.image_id, 320.0, k) {
                c = c.child(image);
            }
        }
    }
    c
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
