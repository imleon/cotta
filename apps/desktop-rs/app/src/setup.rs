//! A machine's setup steps (host key, install, start, register, pairing) and what went wrong, with their actions.
use cotta_core::directory::MachineKind;
use cotta_core::state::{MachineAction, MachineState};
use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit};

use crate::state::{App, Machine};

fn button(machine: &Machine, label: &str, action: MachineAction, primary: bool, k: &Kit) -> El {
    let id = machine.id.clone();
    Button::new(label)
        .variant(if primary { ButtonVariant::Contrast } else { ButtonVariant::Neutral })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut App| s.act_on(&id, action.clone()))
        .build(k)
        .key(format!("{}:{label}", machine.id))
}

/// The step's title, explanation and actions.
fn step(machine: &Machine, k: &Kit) -> (String, Option<String>, Vec<El>) {
    let label = &machine.label;
    // "this Mac" reads better than "This Mac" mid-sentence.
    let name = if machine.kind == MachineKind::Local {
        "this Mac".to_owned()
    } else {
        label.clone()
    };
    let b = |label: &str, action: MachineAction, primary: bool| button(machine, label, action, primary, k);
    match &machine.state {
        MachineState::Checking => (format!("Connecting to {label}…"), None, vec![]),
        MachineState::SignedOut => ("Sign in to use Cotta".into(), None, vec![]),
        MachineState::NotOnAccount { machine_id, fingerprint } => (
            format!("{label} isn't on your Cotta account"),
            Some(format!(
                "It is registered as {machine_id}, which your account doesn't have: it was removed there, or it belongs to another account. Register it to your account again; if it belongs to another account, remove it there first.\nMachine key {fingerprint}"
            )),
            vec![
                b("Register to this account", MachineAction::Reregister, true),
                b("Check again", MachineAction::Retry, false),
            ],
        ),
        MachineState::HostUnknown { fingerprints } => (
            format!("Trust {label}?"),
            Some(format!(
                "Cotta hasn't connected to this host before. Check that its key fingerprint matches the one the host shows for itself (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on it):\n\n{}",
                fingerprints.join("\n")
            )),
            vec![b("Trust and connect", MachineAction::TrustHost, true)],
        ),
        MachineState::NotInstalled { can_install, command } => (
            format!("Cotta isn't installed on {name}"),
            command.clone().map(|c| format!("To install it by hand, run:\n{c}")),
            if *can_install {
                vec![
                    b("Install", MachineAction::Install, true),
                    b("Check again", MachineAction::Retry, false),
                ]
            } else {
                vec![b("Check again", MachineAction::Retry, false)]
            },
        ),
        MachineState::Installing { step } => (format!("Installing Cotta on {name}…"), step.clone(), vec![]),
        MachineState::Updating { from, to } => (
            format!("Updating Cotta from {from} to {to}…"),
            Some("Running turns carry on through the restart.".into()),
            vec![],
        ),
        MachineState::NotRunning => (
            format!("Cotta isn't running on {name}"),
            None,
            vec![b("Start", MachineAction::Start, true)],
        ),
        MachineState::Starting => (
            "Starting Cotta…".into(),
            Some("The first start indexes your Claude Code sessions, which can take a minute.".into()),
            vec![],
        ),
        MachineState::Unregistered { fingerprint } => (
            format!("Link {name} to your Cotta account"),
            Some(format!("Machine key {fingerprint}")),
            vec![b("Register", MachineAction::Register, true)],
        ),
        MachineState::Registering { user_code, .. } => (
            format!("Registering {name} to your Cotta account…"),
            user_code.clone().map(|c| format!("Code {c}")),
            vec![b("Cancel", MachineAction::CancelRegister, false)],
        ),
        MachineState::AwaitingConnect {
            install_command,
            connect_command,
            code_expires_at_ms,
            ..
        } => {
            let minutes = ((code_expires_at_ms - now_ms()) / 60_000).max(0);
            let mut body = String::new();
            if let Some(install) = install_command {
                body.push_str(&format!(
                    "Run this on the machine to install Cotta and connect:\n{install}\n\nIf Cotta is already installed there:\n"
                ));
            } else {
                body.push_str("Run this on the machine:\n");
            }
            body.push_str(connect_command);
            body.push_str(&format!(
                "\n\nThe code in it works for about {minutes} more minutes. Cotta pairs as soon as the machine listens."
            ));
            (
                format!("Connect {label}"),
                Some(body),
                vec![b("New code", MachineAction::NewCode, false)],
            )
        }
        MachineState::Pairing => (format!("Pairing Cotta with {name}…"), None, vec![]),
        MachineState::Ready { .. } => ("Connected".into(), None, vec![]),
        MachineState::Reconnecting { message, .. } => (
            format!("{message} Reconnecting…"),
            None,
            vec![b("Retry now", MachineAction::Retry, false)],
        ),
        MachineState::Error { message, details } => (message.clone(), details.clone(), vec![b("Retry", MachineAction::Retry, true)]),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// A word or two on how the machine is, for its sidebar row.
pub fn status(state: &MachineState) -> &'static str {
    match state {
        MachineState::Ready { .. } => "Connected",
        MachineState::Checking | MachineState::Pairing => "Connecting…",
        MachineState::Reconnecting { .. } => "Reconnecting…",
        MachineState::Installing { .. } | MachineState::Updating { .. } | MachineState::Starting => "Setting up…",
        MachineState::Error { .. } => "Can't connect",
        MachineState::SignedOut => "Signed out",
        MachineState::NotOnAccount { .. } => "Not on your account",
        MachineState::AwaitingConnect { .. } => "Waiting for it to connect…",
        _ => "Needs setup",
    }
}

/// The main pane for a connected machine without a usable Claude Code: what to do there, and checking again.
pub fn claude_view(machine: &Machine, k: &Kit) -> El {
    use cotta_core::api::ClaudeCliStatusV2 as Claude;
    let name = if machine.kind == MachineKind::Local {
        "this Mac".to_owned()
    } else {
        machine.label.clone()
    };
    let (title, body, docs) = match &machine.claude {
        Some(Claude::Unsupported {
            version,
            minimum_version,
            install_docs_url,
            ..
        }) => (
            format!("Claude Code {version} on {name} is too old"),
            format!("Cotta needs Claude Code {minimum_version} or newer. Update it there (`claude update`), then check again."),
            install_docs_url.clone(),
        ),
        Some(Claude::Unrecognized {
            path, install_docs_url, ..
        }) => (
            format!("Cotta can't tell which Claude Code is on {name}"),
            format!("{path} didn't report a version Cotta recognizes. Reinstall Claude Code there, then check again."),
            install_docs_url.clone(),
        ),
        Some(Claude::NotFound { install_docs_url, .. }) => (
            format!("Claude Code isn't installed on {name}"),
            "Cotta runs your sessions there with Claude Code. Install it there, sign in by running `claude` once, then check again."
                .to_owned(),
            install_docs_url.clone(),
        ),
        _ => return col().grow(1.0),
    };
    let id = machine.id.clone();
    let actions = row()
        .gap(8.0)
        .child(
            Button::new("Open the install guide")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.core.directory.open_url(&docs))
                .build(k)
                .key(format!("{}:claude-docs", machine.id)),
        )
        .child(
            Button::new("Check again")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| crate::bridge::load_claude(s, &id, true))
                .build(k)
                .key(format!("{}:claude-recheck", machine.id)),
        );
    col()
        .key("claude-missing")
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(12.0)
        .px(48.0)
        .child(
            text(title)
                .font(k.ty.body_medium)
                .color(k.c.text_base)
                .wrap()
                .align(rune::Align::Center),
        )
        .child(
            text(body)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .align(rune::Align::Center)
                .max_w(560.0),
        )
        .child(actions)
}

/// The main pane while the current machine isn't connected and no session is open.
pub fn view(machine: &Machine, k: &Kit) -> El {
    let (title, body, mut actions) = step(machine, k);
    if machine.kind != MachineKind::Local {
        let id = machine.id.clone();
        actions.push(
            Button::new("Remove machine…")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.ask_remove(id.clone(), false))
                .build(k)
                .key("remove-machine"),
        );
    }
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
pub fn banner(machine: &Machine, k: &Kit) -> El {
    let (title, _, actions) = step(machine, k);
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
