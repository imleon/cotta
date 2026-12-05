//! This Mac's setup steps (install, start, register, pairing) and what went wrong, with their actions.
use cotta_core::state::{MachineAction, MachineState};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

use crate::state::App;

fn button(label: &str, action: MachineAction, primary: bool, k: &Kit) -> El {
    Button::new(label)
        .variant(if primary { ButtonVariant::Contrast } else { ButtonVariant::Neutral })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut App| s.act(action.clone()))
        .build(k)
}

/// The step's title, explanation and actions.
fn step(state: &MachineState, k: &Kit) -> (String, Option<String>, Vec<El>) {
    match state {
        MachineState::Checking => ("Connecting to This Mac…".into(), None, vec![]),
        MachineState::HostUnknown { .. } => ("Unknown host".into(), None, vec![]),
        MachineState::NotInstalled { can_install, command } => (
            "Cotta isn't installed on this Mac".into(),
            command.clone().map(|c| format!("To install it by hand, run:\n{c}")),
            if *can_install {
                vec![button("Install", MachineAction::Install, true, k)]
            } else {
                vec![button("Check again", MachineAction::Retry, false, k)]
            },
        ),
        MachineState::Installing => ("Installing Cotta…".into(), None, vec![]),
        MachineState::Updating { from, to } => (
            format!("Updating Cotta from {from} to {to}…"),
            Some("Running turns carry on through the restart.".into()),
            vec![],
        ),
        MachineState::NotRunning => (
            "Cotta isn't running on this Mac".into(),
            None,
            vec![button("Start", MachineAction::Start, true, k)],
        ),
        MachineState::Starting => (
            "Starting Cotta…".into(),
            Some("The first start indexes your Claude Code sessions, which can take a minute.".into()),
            vec![],
        ),
        MachineState::Unregistered { fingerprint } => (
            "Link this Mac to your Cotta account".into(),
            Some(format!("Registering opens your browser to approve it.\nMachine key {fingerprint}")),
            vec![button("Register", MachineAction::Register, true, k)],
        ),
        MachineState::Registering { user_code, .. } => (
            "Approve this Mac in your browser".into(),
            user_code.clone().map(|c| format!("Code {c}")),
            vec![button("Cancel", MachineAction::CancelRegister, false, k)],
        ),
        MachineState::Pairing => ("Pairing Cotta with this Mac…".into(), None, vec![]),
        MachineState::Ready { .. } => ("Connected".into(), None, vec![]),
        MachineState::Reconnecting { message, .. } => (
            format!("{message} Reconnecting…"),
            None,
            vec![button("Retry now", MachineAction::Retry, false, k)],
        ),
        MachineState::Error { message, details } => (
            message.clone(),
            details.clone(),
            vec![button("Retry", MachineAction::Retry, true, k)],
        ),
    }
}

/// The main pane while This Mac isn't connected and nothing was loaded yet.
pub fn view(s: &App, k: &Kit) -> El {
    let (title, body, actions) = step(&s.machine_state, k);
    let mut c = col().key("setup").grow(1.0).min_h(0.0).center().gap(12.0).px(48.0).child(
        text(title)
            .font(k.ty.body_medium)
            .color(k.c.text_base)
            .wrap()
            .align(rune::Align::Center),
    );
    if let Some(body) = body {
        c = c.child(
            text(body)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .selectable(true)
                .align(rune::Align::Center)
                .max_w(640.0),
        );
    }
    c.child(row().gap(8.0).children(actions))
}

/// A strip above the timeline while the connection is being restored.
pub fn banner(s: &App, k: &Kit) -> El {
    let (title, _, actions) = step(&s.machine_state, k);
    row()
        .key("banner")
        .w_full()
        .px(16.0)
        .py(8.0)
        .gap(12.0)
        .items_center()
        .fill(k.c.layer_01)
        .child(text(title).font(k.ty.small).color(k.c.text_muted).truncate().shrink())
        .child(col().grow(1.0))
        .children(actions)
}
