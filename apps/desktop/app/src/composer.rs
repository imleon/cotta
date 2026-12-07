//! The bottom of a session: what Claude is waiting on (permission requests and questions), the message box, and the
//! session's mode, model and effort.
use cotta_core::api::EffortLevel;
use cotta_core::api::sessions::{PendingApproval, PermissionChoice};
use rune::{El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, Checkbox, ControlSize, Kit, Markdown, RadioGroup, RadioItem, Select, TextArea, TextInput};

use crate::state::{App, MODES, Menu, OTHER};

const MAX_WIDTH: f32 = 820.0;

pub fn view(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut stack = col().w_full().max_w(MAX_WIDTH).gap(8.0);
    for request in s.pending() {
        stack = stack.child(if request.tool_name == "AskUserQuestion" {
            question_card(s, request, k)
        } else {
            approval_card(s, request, k)
        });
    }
    stack = stack.child(message_box(s, k, layer));
    row().w_full().px(24.0).pb(16.0).justify_center().child(stack)
}

fn card(k: &Kit, key: String) -> El {
    col()
        .key(key)
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_base)
}

/// The part of a request's input that says what it does: the command, the file, the address.
fn approval_detail(request: &PendingApproval) -> Option<String> {
    for key in ["command", "file_path", "notebook_path", "path", "url", "pattern"] {
        if let Some(value) = request.input.get(key).and_then(|v| v.as_str()) {
            return Some(value.to_owned());
        }
    }
    if request.input.as_object().is_none_or(|input| input.is_empty()) {
        return None;
    }
    let json = serde_json::to_string(&request.input).unwrap_or_default();
    Some(if json.chars().count() > 400 {
        format!("{}…", json.chars().take(400).collect::<String>())
    } else {
        json
    })
}

fn approval_card(s: &App, request: &PendingApproval, k: &Kit) -> El {
    let id = request.request_id.clone();
    let busy = s.answering.contains(&id);
    let plan = request
        .input
        .get("plan")
        .and_then(|p| p.as_str())
        .filter(|_| request.tool_name == "ExitPlanMode");
    let title = request
        .title
        .clone()
        .or_else(|| plan.map(|_| "Start on this plan?".to_owned()))
        .unwrap_or_else(|| format!("Allow {}?", request.display_name.as_deref().unwrap_or(&request.tool_name)));
    let mut c = card(k, format!("approval:{id}")).child(text(title).font(k.ty.body_medium).color(k.c.text_base).wrap());
    if let Some(description) = &request.description {
        c = c.child(text(description.clone()).font(k.ty.small).color(k.c.text_muted).wrap());
    }
    if let Some(plan) = plan {
        // The plan Claude asks to start on, as it reads; long ones scroll.
        c = c.child(
            col()
                .key(format!("plan:{id}"))
                .w_full()
                .max_h(320.0)
                .scroll(rune::ScrollSpec::default())
                .padding(8.0)
                .radius(k.radius.md)
                .fill(k.c.surface_base)
                .child(Markdown::new(plan.to_owned()).selectable(true).build(k).w_full()),
        );
    } else if let Some(detail) = approval_detail(request) {
        c = c.child(
            text(detail)
                .font(k.ty.mono)
                .color(k.c.text_base)
                .wrap()
                .padding(8.0)
                .w_full()
                .radius(k.radius.md)
                .fill(k.c.surface_base),
        );
    }
    let button = |label: &str, variant: ButtonVariant, decision: PermissionChoice, name: &str| {
        let id = id.clone();
        Button::new(label.to_owned())
            .variant(variant)
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press({
                let id = id.clone();
                move |s: &mut App| s.decide(&id, decision)
            })
            .build(k)
            .key(format!("{name}:{id}"))
    };
    let mut actions = row().w_full().gap(8.0).items_center().child(col().grow(1.0));
    actions = actions.child(button("Deny", ButtonVariant::Ghost, PermissionChoice::Deny, "deny"));
    if request.suggestion.is_some() {
        actions = actions.child(button(
            "Always allow",
            ButtonVariant::Neutral,
            PermissionChoice::AllowSuggestion,
            "allow_suggestion",
        ));
    }
    actions = actions.child(button("Allow", ButtonVariant::Contrast, PermissionChoice::Allow, "allow"));
    c.child(actions)
}

fn question_card(s: &App, request: &PendingApproval, k: &Kit) -> El {
    let id = request.request_id.clone();
    let questions = App::questions_of(request);
    let draft = s.questions.get(&id);
    let busy = s.answering.contains(&id);
    let mut c = card(k, format!("question:{id}"));
    for (i, q) in questions.iter().enumerate() {
        let multi = q.multi_select;
        let selected = draft.and_then(|d| d.selected.get(i)).map(Vec::as_slice).unwrap_or(&[]);
        let is = |label: &str| selected.iter().any(|l| l == label);
        if let Some(header) = &q.header {
            c = c.child(text(header.clone()).font(k.ty.small_medium).color(k.c.text_faint));
        }
        c = c.child(text(q.question.clone()).font(k.ty.body_medium).color(k.c.text_base).wrap());
        let labels = q
            .options
            .iter()
            .map(|o| (o.label.clone(), o.description.clone()))
            .chain([(OTHER.to_owned(), None)]);
        let mut options = col().w_full().gap(4.0).key(format!("options:{id}:{i}"));
        if multi {
            for (label, description) in labels {
                let shown = if label == OTHER { "Other".to_owned() } else { label.clone() };
                let mut b = Checkbox::new(is(&label)).label(shown);
                if let Some(d) = description {
                    b = b.description(d);
                }
                let (id, label) = (id.clone(), label.clone());
                options = options.child(b.on_toggle(move |s: &mut App| s.choose(&id, i, &label, true)).build(k));
            }
        } else {
            let mut group = RadioGroup::new();
            for (label, description) in labels {
                let shown = if label == OTHER { "Other".to_owned() } else { label.clone() };
                let mut item = RadioItem::new(shown, is(&label));
                if let Some(d) = description {
                    item = item.description(d);
                }
                let (id, label) = (id.clone(), label.clone());
                group = group.item(item.on_select(move |s: &mut App| s.choose(&id, i, &label, false)));
            }
            options = options.child(group.build(k));
        }
        c = c.child(options);
        if is(OTHER) {
            let empty = rune::TextEdit::new("");
            let edit = draft.and_then(|d| d.other.get(i)).unwrap_or(&empty);
            let id = id.clone();
            c = c.child(
                TextInput::new(edit)
                    .placeholder("Your answer")
                    .label("Other")
                    .width(None)
                    .on_edit(move |s: &mut App| s.other_edit(&id, i))
                    .build(k)
                    .key(format!("other:{}:{i}", request.request_id)),
            );
        }
    }
    let complete = s.question_complete(&id, questions.len());
    let (skip, submit) = (request.clone(), request.clone());
    c.child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(col().grow(1.0))
            .child(
                Button::new("Skip")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .disabled(busy)
                    .on_press(move |s: &mut App| s.answer_questions(&skip, true))
                    .build(k)
                    .key(format!("skip:{id}")),
            )
            .child(
                Button::new("Answer")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .disabled(busy || !complete)
                    .on_press(move |s: &mut App| s.answer_questions(&submit, false))
                    .build(k)
                    .key(format!("answer:{id}")),
            ),
    )
}

fn toggle(menu: Menu) -> impl Fn(&mut App) {
    move |s: &mut App| s.menu = if s.menu == Some(menu) { None } else { Some(menu) }
}

/// The session's mode, model and effort, each a compact select.
fn pickers(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let (mode, model, effort) = s.turn_options();
    let mut bar = row().gap(4.0).items_center().shrink();
    let labels: Vec<&str> = MODES.iter().map(|(_, l)| *l).collect();
    let current = MODES.iter().find(|(m, _)| Some(m.to_string()) == mode).map(|(_, l)| *l);
    bar = bar.child(
        Select::new("mode", &labels)
            .label("Permission mode")
            .menu_width(200.0)
            .placeholder("Mode")
            .current(current)
            .open(s.menu == Some(Menu::Mode))
            .on_toggle(toggle(Menu::Mode))
            .on_close(|s: &mut App| s.menu = None)
            .on_choose(|s: &mut App, label: &str, _: &mut Tx| {
                if let Some((mode, _)) = MODES.iter().find(|(_, l)| *l == label) {
                    s.set_mode(*mode);
                }
            })
            .build(k, layer),
    );
    let models = s.models_for_selected();
    if !models.is_empty() {
        let names: Vec<String> = models.iter().map(|m| m.display_name.clone()).collect();
        let item = App::model_item(models, model.as_deref());
        let current = item.map(|m| m.display_name.clone()).or(model.clone());
        let values: Vec<(String, String)> = models.iter().map(|m| (m.display_name.clone(), m.value.clone())).collect();
        bar = bar.child(
            Select::new("model", &names)
                .label("Model")
                .menu_width(220.0)
                .placeholder("Model")
                .current(current.as_deref())
                .open(s.menu == Some(Menu::Model))
                .on_toggle(toggle(Menu::Model))
                .on_close(|s: &mut App| s.menu = None)
                .on_choose(move |s: &mut App, label: &str, _: &mut Tx| {
                    if let Some((_, value)) = values.iter().find(|(name, _)| name == label) {
                        s.set_model(value.clone());
                    }
                })
                .build(k, layer),
        );
        let levels: Vec<EffortLevel> = item.map(|m| m.supported_effort_levels.clone()).unwrap_or_default();
        if !levels.is_empty() {
            let names: Vec<String> = levels.iter().map(|l| l.to_string()).collect();
            let current = effort.filter(|e| names.contains(e));
            bar = bar.child(
                Select::new("effort", &names)
                    .label("Effort")
                    .placeholder("Effort")
                    .current(current.as_deref())
                    .open(s.menu == Some(Menu::Effort))
                    .on_toggle(toggle(Menu::Effort))
                    .on_close(|s: &mut App| s.menu = None)
                    .on_choose(move |s: &mut App, label: &str, _: &mut Tx| {
                        if let Some(level) = levels.iter().find(|l| l.to_string() == label) {
                            s.set_effort(*level);
                        }
                    })
                    .build(k, layer),
            );
        }
    }
    bar
}

fn message_box(s: &App, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.busy();
    let action = if busy {
        Button::new("Stop")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut App| s.interrupt())
            .build(k)
            .key("stop")
    } else {
        Button::new(if s.sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut App| s.send())
            .build(k)
            .key("send")
    };
    let mut footer = row().w_full().gap(8.0).items_center();
    if s.draft.is_none() {
        footer = footer.child(pickers(s, k, layer));
    }
    if let Some(notice) = &s.notice {
        footer = footer.child(text(notice.clone()).font(k.ty.small).color(k.c.text_muted).truncate().shrink());
    }
    footer = footer.child(col().grow(1.0)).child(action);
    col()
        .w_full()
        .padding(10.0)
        .gap(8.0)
        .radius(k.radius.lg)
        .fill(k.c.surface_raised)
        .border(1.0, k.c.border_base)
        .child(
            TextArea::new(&s.composer)
                .plain()
                .width(None)
                .auto_grow(1, 10)
                .placeholder(if s.draft.is_some() {
                    "Start a new session…"
                } else {
                    "Ask Claude…"
                })
                .label("Message")
                .on_edit(|s: &mut App| &mut s.composer)
                .on_submit(|s: &mut App, _| s.send())
                .build(k)
                .key("composer"),
        )
        .child(footer)
}
