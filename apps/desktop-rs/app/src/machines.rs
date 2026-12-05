//! The machines in the sidebar: each one's row, the account's machines not paired here, the sign-in to the account,
//! and the dialogs to add a machine (over SSH or directly) and to remove one.
use cotta_core::cloud::CloudState;
use cotta_core::directory::MachineKind;
use rune::{El, col, row, text};
use rune_kit::shell::{RowStatus, SidebarRow};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit, SegmentedControl, TextInput};

use crate::state::App;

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
        r = r.on_close(move |s: &mut App, _| s.removing = Some(remove.clone()));
    }
    r.on_select(move |s: &mut App, _| s.machine_pressed(id.clone())).build(k)
}

/// A machine on the account that this app hasn't paired.
pub fn account_row(s: &App, i: usize, k: &Kit) -> El {
    let machine = &s.account[i];
    let id = machine.machine_id.clone();
    SidebarRow::new(machine.name.clone())
        .subtitle(if machine.online {
            "On your account · not paired"
        } else {
            "On your account · offline"
        })
        .height(40.0)
        .title_style(k.ty.small_medium)
        .subtitle_color(k.c.text_faint)
        .selected(s.account_view.as_deref() == Some(machine.machine_id.as_str()))
        .on_select(move |s: &mut App, _| s.show_account_machine(id.clone()))
        .build(k)
}

/// The main pane for an account machine: how to pair it with this app.
pub fn account_view(s: &App, machine_id: &str, k: &Kit) -> El {
    let Some(machine) = s.account.iter().find(|m| m.machine_id == machine_id) else {
        return col().grow(1.0);
    };
    let (body, action) = match &machine.address {
        Some(address) => (
            format!(
                "It's on your Cotta account and accepts direct connections at {address}. Pairing shows a command to run on it once, so it trusts this app."
            ),
            Some(address.clone()),
        ),
        None => (
            "It's on your Cotta account. Add it over SSH with the + button, or run `cotta connect --listen <its address>` on it to accept direct connections.".to_owned(),
            None,
        ),
    };
    let mut actions = row().gap(8.0);
    if let Some(address) = action {
        actions = actions.child(
            Button::new("Pair directly")
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.pair_account_machine(address.clone()))
                .build(k)
                .key("pair-account"),
        );
    }
    col()
        .key("account-machine")
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(12.0)
        .px(48.0)
        .child(
            text(format!("{} isn't paired with this app", machine.name))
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
        let kinds = SegmentedControl::new(&["SSH", "Direct"], Some(usize::from(adding.direct)))
            .label("Connect over")
            .on_pick(|s: &mut App, i: usize, _| {
                if let Some(adding) = &mut s.adding {
                    adding.direct = i == 1;
                    adding.error = None;
                }
            })
            .build(k)
            .key("machine-kind");
        let (label, placeholder, note) = if adding.direct {
            (
                "Address",
                "the IP or host name this Mac reaches it at, optionally :port",
                "For a machine this Mac can't reach over SSH. Cotta shows a command to run on it once; the connection is TLS, pinned to that machine's certificate.",
            )
        } else {
            (
                "SSH host",
                "an ~/.ssh/config alias, user@host, or ssh://user@host:port",
                "Cotta connects with your ssh setup (~/.ssh/config, keys and ssh-agent) and never asks for a password.",
            )
        };
        let mut body = col().w_full().gap(8.0).px(16.0).pb(16.0).child(kinds).child(
            TextInput::new(&adding.destination)
                .label(label)
                .placeholder(placeholder)
                .width(None)
                .text_style(k.ty.mono)
                .on_edit(|s: &mut App| match s.adding.as_mut() {
                    Some(adding) => &mut adding.destination,
                    None => &mut s.spare,
                })
                .on_submit(|s: &mut App, _| s.add_machine())
                .build(k)
                .key("machine-destination"),
        );
        if let Some(error) = &adding.error {
            body = body.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap());
        }
        body = body.child(text(note).font(k.ty.small).color(k.c.text_faint).wrap());
        body = body.child(
            row()
                .w_full()
                .gap(8.0)
                .child(col().grow(1.0))
                .child(
                    Button::new("Cancel")
                        .variant(ButtonVariant::Ghost)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.adding = None)
                        .build(k)
                        .key("machine-cancel"),
                )
                .child(
                    Button::new("Add")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .disabled(adding.destination.text.trim().is_empty())
                        .on_press(|s: &mut App| s.add_machine())
                        .build(k)
                        .key("machine-add"),
                ),
        );
        Dialog::new("add-machine", "Add a machine")
            .description("A Linux or Mac with your Claude Code sessions. Cotta runs its daemon there.")
            .open(true)
            .width(480.0)
            .fit()
            .on_close(|s: &mut App| s.adding = None)
            .child(body)
            .build(k, layer);
    }
    if let Some(machine) = s.removing.as_deref().and_then(|id| s.machine(id)) {
        let body = col().w_full().gap(8.0).px(16.0).pb(16.0).child(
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
                    Button::new("Remove")
                        .variant(ButtonVariant::Contrast)
                        .control_size(ControlSize::Small)
                        .on_press(|s: &mut App| s.remove_machine())
                        .build(k)
                        .key("remove-confirm"),
                ),
        );
        Dialog::new("remove-machine", format!("Remove {}?", machine.label))
            .description(
                "Cotta stops connecting to it here. Cotta keeps running there, and still trusts this app until you revoke it there.",
            )
            .open(true)
            .width(420.0)
            .fit()
            .on_close(|s: &mut App| s.removing = None)
            .child(body)
            .build(k, layer);
    }
}
