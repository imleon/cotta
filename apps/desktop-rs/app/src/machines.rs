//! The machines in the sidebar: each one's row, the sign-in to the account, and the dialogs to add a machine
//! (installing Cotta on it over SSH) and to remove one. The account's machines are listed on their own, reached
//! directly.
use cotta_core::cloud::CloudState;
use cotta_core::directory::MachineKind;
use cotta_core::install::{InstallAction, InstallState};
use rune::{El, col, row, text};
use rune_kit::shell::{RowStatus, SidebarRow};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit, TextInput};

use crate::state::{AddMachine, App};

/// A machine's row: its name and how it is; machines other than This Mac can be removed from it.
pub fn sidebar_row(s: &App, m: usize, k: &Kit) -> El {
    let machine = &s.machines[m];
    let id = machine.id.clone();
    let open = machine.open;
    let mut subtitle = crate::setup::status(&machine.state).to_owned();
    if let Some(error) = &machine.projects_error
        && machine.state.ready()
    {
        subtitle = error.clone();
    } else if machine.without_claude() {
        subtitle = format!("{subtitle} · Claude Code missing");
    } else if machine.state.ready()
        && let Some(address) = &machine.address
    {
        subtitle = format!("{subtitle} · {address}");
    }
    let mut r = SidebarRow::new(format!("{} {}", if open { "▾" } else { "▸" }, machine.label))
        .subtitle(subtitle)
        .height(40.0)
        .title_style(k.ty.small_medium)
        .selected(s.current == machine.id && s.selected.is_none() && s.draft.is_none() && !machine.state.ready());
    if !machine.state.ready() {
        r = r.status(RowStatus::Attention);
    }
    if machine.kind != MachineKind::Local {
        let remove = id.clone();
        r = r.on_close(move |s: &mut App, _| s.ask_remove(remove.clone()));
    }
    r.on_select(move |s: &mut App, _| s.machine_pressed(id.clone())).build(k)
}

/// The main pane when no machine is chosen and This Mac has no Cotta: the ways to a machine.
pub fn no_machine_view(s: &App, k: &Kit) -> El {
    let body = if s.machines.len() <= 1 {
        "Your Cotta account has no machines yet. Add one (Cotta installs itself there over SSH), or use this Mac too. A machine you register with `cotta register` shows up here on its own."
    } else {
        "Choose one of your machines in the sidebar, add another, or use this Mac too."
    };
    col()
        .key("no-machine")
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(12.0)
        .px(48.0)
        .child(text("Your machines").font(k.ty.body_medium).color(k.c.text_base))
        .child(
            text(body)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .align(rune::Align::Center)
                .max_w(560.0),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Add a machine")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.open_add_machine())
                        .build(k)
                        .key("no-machine-add"),
                )
                .child(
                    Button::new("Use this Mac too")
                        .variant(ButtonVariant::Neutral)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.use_this_mac())
                        .build(k)
                        .key("no-machine-local"),
                ),
        )
}

/// The whole window while signed out: Cotta is used only through a Cotta account, This Mac included.
pub fn sign_in_view(s: &App, k: &Kit) -> El {
    let (body, button) = match &s.cloud {
        CloudState::SigningIn => (
            "Continue in your browser…".to_owned(),
            Button::new("Cancel")
                .variant(ButtonVariant::Neutral)
                .on_press(|s: &mut App| s.core.directory.cloud().cancel_sign_in())
                .build(k)
                .key("sign-in-cancel"),
        ),
        CloudState::SignedOut { error } => (
            error
                .clone()
                .unwrap_or_else(|| "Sign in with GitHub to use your machines, this Mac included.".to_owned()),
            Button::new("Sign in")
                .variant(ButtonVariant::Contrast)
                .on_press(|s: &mut App| s.core.directory.sign_in())
                .build(k)
                .key("sign-in"),
        ),
        CloudState::SignedIn { .. } => (String::new(), col()),
    };
    col()
        .key("sign-in-view")
        .w_full()
        .h_full()
        .center()
        .gap(12.0)
        .px(48.0)
        .child(text("Sign in to Cotta").font(k.ty.body_medium).color(k.c.text_base))
        .child(
            text(body)
                .font(k.ty.small)
                .color(k.c.text_muted)
                .wrap()
                .align(rune::Align::Center)
                .max_w(420.0),
        )
        .child(button)
}

/// The sign-in to the user's Cotta account, at the sidebar's foot.
pub fn account_footer(s: &App, k: &Kit) -> El {
    let small = |label: &str, key: &str, f: fn(&mut App)| {
        Button::new(label)
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| f(s))
            .build(k)
            .key(key.to_owned())
    };
    let (line, button, error) = match &s.cloud {
        CloudState::SignedIn { github_login } => (
            format!("Signed in as {github_login}"),
            small("Sign out", "sign-out", |s| s.core.directory.sign_out()),
            None,
        ),
        CloudState::SigningIn => (
            "Continue in your browser…".to_owned(),
            small("Cancel", "sign-in-cancel", |s| s.core.directory.cloud().cancel_sign_in()),
            None,
        ),
        CloudState::SignedOut { error } => (
            "Not signed in".to_owned(),
            small("Sign in", "sign-in", |s| s.core.directory.sign_in()),
            error.clone(),
        ),
    };
    let mut c = col().w_full().px(12.0).py(8.0).gap(4.0).child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(text(line).font(k.ty.small).color(k.c.text_muted).truncate().shrink())
            .child(col().grow(1.0))
            .child(button),
    );
    if let Some(error) = error {
        c = c.child(text(error).font(k.ty.small).color(k.c.text_faint).wrap());
    }
    c
}

/// The Add machine and Remove machine dialogs, when open.
pub fn build(s: &App, k: &Kit, layer: &mut Vec<El>) {
    if let Some(adding) = &s.adding {
        add_dialog(s, adding, k, layer);
    }
    if let Some(removing) = &s.removing {
        let name = s.machine(&removing.id).map(|m| m.label.clone());
        let Some(name) = name else { return };
        let mut body = col().w_full().gap(8.0).px(16.0).pb(16.0);
        if let Some(error) = &removing.error {
            body = body.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap());
        }
        let body = body.child(
            row()
                .w_full()
                .gap(8.0)
                .child(col().grow(1.0))
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.removing = None)
                        .build(k)
                        .key("remove-cancel"),
                )
                .child(
                    Button::new(if removing.busy { "Removing…" } else { "Remove" })
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .disabled(removing.busy)
                        .on_press(|s: &mut App| s.remove_machine())
                        .build(k)
                        .key("remove-confirm"),
                ),
        );
        Dialog::new("remove-machine", format!("Remove {name} from your account?"))
            .description(
                "It goes from your Cotta account, so from Cotta on all your Macs. Cotta keeps running there; to use it again, add it again.",
            )
            .open(true)
            .width(420.0)
            .fit()
            .on_close(|s: &mut App| s.removing = None)
            .child(body)
            .build(k, layer);
    }
}

/// Add machine: Cotta installs itself on it over SSH, lets it listen for direct connections and registers it to the
/// account; then the machine is the account's, reached directly.
fn add_dialog(s: &App, adding: &AddMachine, k: &Kit, layer: &mut Vec<El>) {
    let small = |label: &str, primary: bool| {
        Button::new(label)
            .variant(if primary { ButtonVariant::Contrast } else { ButtonVariant::Ghost })
            .control_size(ControlSize::Small)
    };
    let mut body = col().w_full().gap(8.0).px(16.0).pb(16.0);
    let mut actions = row().w_full().gap(8.0).child(col().grow(1.0));
    match &adding.install {
        None => {
            body = body
                .child(
                    TextInput::new(&adding.destination)
                        .label("SSH host")
                        .placeholder("an ~/.ssh/config alias, user@host, or ssh://user@host:port")
                        .width(None)
                        .text_style(k.ty.mono)
                        .on_edit(|s: &mut App| match s.adding.as_mut() {
                            Some(adding) => &mut adding.destination,
                            None => &mut s.spare,
                        })
                        .on_submit(|s: &mut App, _| s.add_machine())
                        .build(k)
                        .key("machine-destination"),
                )
                .child(
                    TextInput::new(&adding.listen)
                        .label("Address this Mac reaches it at (optional)")
                        .placeholder("the one SSH reaches it at")
                        .width(None)
                        .text_style(k.ty.mono)
                        .on_edit(|s: &mut App| match s.adding.as_mut() {
                            Some(adding) => &mut adding.listen,
                            None => &mut s.spare,
                        })
                        .on_submit(|s: &mut App, _| s.add_machine())
                        .build(k)
                        .key("machine-listen"),
                );
            if let Some(error) = &adding.error {
                body = body.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap());
            }
            body = body.child(
                text("Cotta uses your ssh setup (~/.ssh/config, keys and ssh-agent) to install itself there, never a password, and connects to it directly from then on. A machine you register to your account with `cotta register` (and `cotta connect --listen <address>`) shows up on its own.")
                    .font(k.ty.small)
                    .color(k.c.text_faint)
                    .wrap(),
            );
            if s.machines.iter().any(|m| s.hidden(m)) {
                body = body.child(
                    small("Use this Mac too", false)
                        .on_press(|s: &mut App| s.use_this_mac())
                        .build(k)
                        .key("machine-local"),
                );
            }
            actions = actions
                .child(
                    small("Cancel", false)
                        .on_press(|s: &mut App| s.adding = None)
                        .build(k)
                        .key("machine-cancel"),
                )
                .child(
                    small("Install", true)
                        .disabled(adding.destination.text.trim().is_empty())
                        .on_press(|s: &mut App| s.add_machine())
                        .build(k)
                        .key("machine-add"),
                );
        }
        Some((_, state)) => {
            let (title, detail) = match state {
                InstallState::Step { step, line } => (step.clone(), line.clone()),
                InstallState::HostUnknown { fingerprints } => (
                    format!("Trust {}?", adding.destination.text.trim()),
                    Some(format!(
                        "Cotta hasn't connected to this host before. Check that its key fingerprint matches the one the host shows for itself (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on it):\n\n{}",
                        fingerprints.join("\n")
                    )),
                ),
                InstallState::Registering { user_code } => (
                    "Registering it to your Cotta account…".to_owned(),
                    user_code.as_ref().map(|c| format!("Code {c}")),
                ),
                InstallState::Done { .. } => ("Done".to_owned(), None),
                InstallState::Failed { message, details } => (message.clone(), details.clone()),
            };
            body = body.child(text(title).font(k.ty.small_medium).color(k.c.text_base).wrap());
            if let Some(detail) = detail {
                body = body.child(text(detail).font(k.ty.small).color(k.c.text_muted).wrap().selectable(true));
            }
            actions = actions.child(
                small("Stop", false)
                    .on_press(|s: &mut App| s.stop_install())
                    .build(k)
                    .key("machine-stop"),
            );
            match state {
                InstallState::HostUnknown { .. } => {
                    actions = actions.child(
                        small("Trust and continue", true)
                            .on_press(|s: &mut App| s.act_on_install(InstallAction::TrustHost))
                            .build(k)
                            .key("machine-trust"),
                    );
                }
                InstallState::Failed { .. } => {
                    actions = actions.child(
                        small("Retry", true)
                            .on_press(|s: &mut App| s.act_on_install(InstallAction::Retry))
                            .build(k)
                            .key("machine-retry"),
                    );
                }
                _ => {}
            }
        }
    }
    Dialog::new("add-machine", "Add a machine")
        .description("A Linux or Mac with your Claude Code sessions. Cotta installs its daemon there over SSH.")
        .open(true)
        .width(520.0)
        .fit()
        .on_close(|s: &mut App| s.adding = None)
        .child(body.child(actions))
        .build(k, layer);
}
