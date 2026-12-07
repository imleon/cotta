//! A machine's place on the chain (reachable, compatible, accessible, usable; This Mac's setup before it), and what to
//! do about it.
use cotta_core::directory::MachineKind;
use cotta_core::state::{Incompatible, MachineAction, MachineState, Setup};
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

/// How long ago `ms` (Unix milliseconds) was, in a few words.
fn ago(ms: i64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let minutes = (now - ms).max(0) / 60_000;
    match minutes {
        0 => "just now".to_owned(),
        1..=59 => format!("{minutes} min ago"),
        60..=2879 => format!("{} h ago", minutes / 60),
        _ => format!("{} days ago", minutes / 1440),
    }
}

/// The step's title, explanation and actions.
fn step(machine: &Machine, k: &Kit) -> (String, Option<String>, Vec<El>) {
    let label = &machine.label;
    let local = machine.kind == MachineKind::Local;
    // "this Mac" reads better than "This Mac" mid-sentence.
    let name = if local { "this Mac".to_owned() } else { label.clone() };
    let b = |label: &str, action: MachineAction, primary: bool| button(machine, label, action, primary, k);
    let retry = |primary: bool| b("Check again", MachineAction::Retry, primary);
    match &machine.state {
        MachineState::Checking => (format!("Connecting to {label}…"), None, vec![]),
        MachineState::SignedOut => ("Sign in to use Cotta".into(), None, vec![]),
        MachineState::Setup(setup) => match setup {
            Setup::NotOnAccount { machine_id, fingerprint } => (
                format!("{label} isn't on your Cotta account"),
                Some(format!(
                    "It is registered as {machine_id}, which your account doesn't have: it was removed there, or it belongs to another account. Register it to your account again; if it belongs to another account, remove it there first.\nMachine key {fingerprint}"
                )),
                vec![b("Register to this account", MachineAction::Reregister, true), retry(false)],
            ),
            Setup::NotInstalled { can_install, command } => (
                format!("Cotta isn't installed on {name}"),
                command.clone().map(|c| format!("To install it by hand, run:\n{c}")),
                if *can_install {
                    vec![b("Install", MachineAction::Install, true), retry(false)]
                } else {
                    vec![retry(false)]
                },
            ),
            Setup::Installing { step } => (format!("Installing Cotta on {name}…"), step.clone(), vec![]),
            Setup::Unregistered { fingerprint } => (
                format!("Link {name} to your Cotta account"),
                Some(format!("Machine key {fingerprint}")),
                vec![b("Register", MachineAction::Register, true)],
            ),
            Setup::Registering { user_code, .. } => (
                format!("Registering {name} to your Cotta account…"),
                user_code.clone().map(|c| format!("Code {c}")),
                vec![b("Cancel", MachineAction::CancelRegister, false)],
            ),
            Setup::Failed { message, details } => (message.clone(), details.clone(), vec![b("Retry", MachineAction::Retry, true)]),
        },
        MachineState::Unreachable(u) if u.starting => (
            u.message.clone(),
            Some("The first start indexes your Claude Code sessions, which can take a minute.".into()),
            vec![],
        ),
        MachineState::Unreachable(u) => {
            let mut body: Vec<String> = Vec::new();
            if let Some(address) = &machine.address {
                body.push(format!("Last connected at {address}."));
            }
            if let Some(seen) = u.last_seen_ms {
                body.push(format!("Last online {}.", ago(seen)));
            }
            if let Some(details) = &u.details {
                body.push(details.clone());
            }
            let body = (!body.is_empty()).then(|| body.join("\n"));
            let mut actions = Vec::new();
            if u.can_start {
                actions.push(b("Start", MachineAction::Start, true));
            }
            if u.retry_at.is_some() {
                (
                    format!("{} Reconnecting…", u.message),
                    body,
                    vec![b("Retry now", MachineAction::Retry, false)],
                )
            } else {
                actions.push(retry(!u.can_start));
                (u.message.clone(), body, actions)
            }
        }
        MachineState::Incompatible(Incompatible::Updating { from, to }) => (
            format!("Updating Cotta on {name} from {from} to {to}…"),
            Some("Running turns carry on through the restart.".into()),
            vec![],
        ),
        MachineState::Incompatible(Incompatible::DaemonTooOld { version, command, details }) => {
            let version = version.as_deref().map(|v| format!(" ({v})")).unwrap_or_default();
            let how = match (local, command) {
                (_, Some(command)) => format!(
                    "Reinstall it there to this app's release{}:\n{command}",
                    if local { "" } else { ", over SSH from Add machine or by running" }
                ),
                (true, None) => "Update it to this app's version.".to_owned(),
                (false, None) => "Reinstall it there, over SSH from Add machine or by hand.".to_owned(),
            };
            let body = [Some(how), details.clone()].into_iter().flatten().collect::<Vec<_>>().join("\n");
            let mut actions = Vec::new();
            if !local {
                actions.push(
                    Button::new("Install over SSH…")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.open_add_machine())
                        .build(k)
                        .key(format!("{}:reinstall", machine.id)),
                );
            }
            actions.push(retry(local));
            (format!("Cotta on {name}{version} is too old for this app"), Some(body), actions)
        }
        MachineState::Incompatible(Incompatible::AppTooOld { version }) => (
            format!(
                "Cotta on {name}{} is newer than this app works with",
                version.as_deref().map(|v| format!(" ({v})")).unwrap_or_default()
            ),
            Some("Update this app: it installs new releases by itself, or download the latest one.".into()),
            vec![retry(false)],
        ),
        MachineState::NoAccess { message } => (
            message.clone(),
            Some(
                "This app may have been signed out of your account, or the machine just left it. Sign in again if it keeps happening."
                    .into(),
            ),
            vec![retry(true)],
        ),
        MachineState::Ready { .. } => ("Connected".into(), None, vec![]),
    }
}

/// A word or two on how the machine is, for its sidebar row (Claude Code is told apart, by the row: a machine without
/// it is connected all the same).
pub fn status(machine: &Machine) -> &'static str {
    match &machine.state {
        MachineState::Ready { .. } => "Connected",
        MachineState::Checking => "Connecting…",
        MachineState::SignedOut => "Signed out",
        MachineState::Setup(Setup::NotOnAccount { .. }) => "Not on your account",
        MachineState::Setup(Setup::Installing { .. } | Setup::Registering { .. }) => "Setting up…",
        MachineState::Setup(Setup::Failed { .. }) => "Can't connect",
        MachineState::Setup(_) => "Needs setup",
        MachineState::Unreachable(u) if u.starting => "Starting…",
        MachineState::Unreachable(u) if u.retry_at.is_some() => "Reconnecting…",
        MachineState::Unreachable(_) => "Unreachable",
        MachineState::Incompatible(Incompatible::Updating { .. }) => "Updating…",
        MachineState::Incompatible(Incompatible::DaemonTooOld { .. }) => "Cotta too old",
        MachineState::Incompatible(Incompatible::AppTooOld { .. }) => "App too old",
        MachineState::NoAccess { .. } => "No access",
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
                .on_press(move |s: &mut App| s.ask_remove(id.clone()))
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
