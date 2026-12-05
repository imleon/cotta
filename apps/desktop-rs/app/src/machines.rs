//! The machines in the sidebar: each one's row, and the dialogs to add an SSH machine and to remove one.
use cotta_core::directory::MachineKind;
use rune::{El, col, row, text};
use rune_kit::shell::{RowStatus, SidebarRow};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, Kit, TextInput};

use crate::state::App;

/// A machine's row: its name and how it is; SSH machines can be removed from it.
pub fn sidebar_row(s: &App, m: usize, k: &Kit) -> El {
    let machine = &s.machines[m];
    let id = machine.id.clone();
    let open = machine.open && machine.state.ready();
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

/// The Add machine and Remove machine dialogs, when open.
pub fn build(s: &App, k: &Kit, layer: &mut Vec<El>) {
    if let Some(adding) = &s.adding {
        let mut body = col().w_full().gap(8.0).px(16.0).pb(16.0).child(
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
        );
        if let Some(error) = &adding.error {
            body = body.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap());
        }
        body = body.child(
            text("Cotta connects with your ssh setup (~/.ssh/config, keys and ssh-agent) and never asks for a password.")
                .font(k.ty.small)
                .color(k.c.text_faint)
                .wrap(),
        );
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
            .description("A Linux or Mac you reach over SSH. Cotta runs its daemon there and connects through an SSH tunnel.")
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
