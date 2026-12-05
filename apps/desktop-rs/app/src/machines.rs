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
    // Every machine is on the account: one that isn't yet is being added.
    if machine.kind != MachineKind::Local && !machine.state.ready() && !s.core.directory.on_account(&machine.id) {
        subtitle = format!("Adding · {subtitle}");
    }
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
        r = r.on_close(move |s: &mut App, _| s.ask_remove(remove.clone(), false));
    }
    r.on_select(move |s: &mut App, _| s.machine_pressed(id.clone())).build(k)
}

/// A machine on the account that this app hasn't paired.
pub fn account_row(s: &App, i: usize, k: &Kit) -> El {
    let machine = &s.account[i];
    let id = machine.machine_id.clone();
    let remove = id.clone();
    SidebarRow::new(machine.name.clone())
        .subtitle(if machine.online { "Not connected here" } else { "Offline" })
        .on_close(move |s: &mut App, _| s.ask_remove(remove.clone(), true))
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
                "It accepts direct connections at {}. Pairing shows a command to run on it once, so it trusts this app. Or connect to it over SSH.",
                crate::state::with_interface(address, machine.interface.as_deref())
            ),
            Some(address.clone()),
        ),
        None => (
            "Connect to it over SSH, or run `cotta connect --listen <its address>` on it to accept direct connections.".to_owned(),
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
    let ssh = row()
        .w_full()
        .max_w(560.0)
        .gap(8.0)
        .items_center()
        .child(
            TextInput::new(&s.account_ssh)
                .placeholder("SSH host: an ~/.ssh/config alias, user@host, or ssh://user@host:port")
                .width(None)
                .text_style(k.ty.mono)
                .on_edit(|s: &mut App| &mut s.account_ssh)
                .on_submit(|s: &mut App, _| s.connect_account_machine())
                .build(k)
                .key("account-ssh")
                .grow(1.0),
        )
        .child(
            Button::new("Connect over SSH")
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(s.account_ssh.text.trim().is_empty())
                .on_press(|s: &mut App| s.connect_account_machine())
                .build(k)
                .key("account-ssh-connect"),
        );
    let id = machine.machine_id.clone();
    actions = actions.child(
        Button::new("Remove from account…")
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(move |s: &mut App| s.ask_remove(id.clone(), true))
            .build(k)
            .key("remove-account"),
    );
    let mut view = col()
        .key("account-machine")
        .grow(1.0)
        .min_h(0.0)
        .center()
        .gap(12.0)
        .px(48.0)
        .child(
            text(format!("{} isn't connected from this app", machine.name))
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
        .child(ssh)
        .child(actions);
    if let Some(error) = &s.account_error {
        view = view.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap().max_w(560.0));
    }
    view
}

/// The main pane when no machine is chosen and This Mac has no Cotta: the ways to a machine.
pub fn no_machine_view(s: &App, k: &Kit) -> El {
    let body = if s.account.is_empty() {
        "Your Cotta account has no machines yet. Add one over SSH or directly, or use this Mac too."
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
        let local_hidden = s.machines.iter().any(|m| s.hidden(m));
        if local_hidden {
            body = body.child(
                Button::new("Use this Mac too")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.use_this_mac())
                    .build(k)
                    .key("machine-local"),
            );
        }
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
    if let Some(removing) = &s.removing {
        let name = if removing.account {
            s.account.iter().find(|m| m.machine_id == removing.id).map(|m| m.name.clone())
        } else {
            s.machine(&removing.id).map(|m| m.label.clone())
        };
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
