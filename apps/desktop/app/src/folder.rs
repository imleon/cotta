//! The folder picker: browses the machine's folders to start a session in one.
use rune::{El, ScrollSpec, col, row, text};
use rune_kit::glyphs;
use rune_kit::shell::SidebarRow;
use rune_kit::{Button, ButtonVariant, Checkbox, ControlSize, Dialog, Kit, TextInput};

use crate::state::App;

pub fn build(s: &App, k: &Kit, layer: &mut Vec<El>) {
    let Some(picker) = &s.folder else { return };
    let mut body = col().w_full().gap(8.0).px(16.0).pb(16.0);
    let listing = picker.listing.as_ref();
    let mut top = row().w_full().gap(8.0).items_center();
    if let Some(parent) = listing.and_then(|l| l.parent.clone()) {
        top = top.child(
            Button::new("Up")
                .variant(ButtonVariant::Ghost)
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut App| s.browse(parent.clone()))
                .build(k)
                .key("folder-up"),
        );
    }
    top = top.child(
        TextInput::new(&picker.path)
            .label("Folder")
            .placeholder("/path/to/folder")
            .width(None)
            .text_style(k.ty.mono)
            .on_edit(|s: &mut App| match s.folder.as_mut() {
                Some(picker) => &mut picker.path,
                // An edit that lands after the picker closed goes nowhere.
                None => &mut s.spare,
            })
            .on_submit(|s: &mut App, _| s.browse_typed())
            .build(k)
            .key("folder-path")
            .grow(1.0),
    );
    body = body.child(top);
    let mut list = col().key("folder-list").w_full().h(300.0).min_h(0.0).scroll(ScrollSpec::default());
    match (listing, &picker.error) {
        (_, Some(error)) => list = list.child(text(error.clone()).font(k.ty.small).color(k.c.text_muted).wrap().padding(8.0)),
        (None, None) => list = list.child(text("Loading…").font(k.ty.small).color(k.c.text_muted).padding(8.0)),
        (Some(listing), None) => {
            let shown: Vec<_> = listing.directories.iter().filter(|d| picker.hidden || !d.hidden).collect();
            if shown.is_empty() {
                list = list.child(text("No folders here").font(k.ty.small).color(k.c.text_muted).padding(8.0));
            }
            for dir in shown {
                let path = dir.path.clone();
                list = list.child(
                    SidebarRow::new(dir.name.clone())
                        .icon(&glyphs::FOLDER)
                        .height(28.0)
                        .on_select(move |s: &mut App, _| s.browse(path.clone()))
                        .build(k)
                        .key(format!("dir:{}", dir.path)),
                );
            }
            if listing.truncated {
                list = list.child(
                    text("Only the first folders are shown")
                        .font(k.ty.small)
                        .color(k.c.text_faint)
                        .padding(8.0),
                );
            }
        }
    }
    body = body.child(list);
    // Never the folder shown before one that failed: only a listing that is current can be chosen.
    let usable = listing.is_some_and(|l| l.usable) && !picker.loading && picker.error.is_none();
    body = body.child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(
                Checkbox::new(picker.hidden)
                    .label("Show hidden folders")
                    .on_toggle(|s: &mut App| {
                        if let Some(p) = &mut s.folder {
                            p.hidden = !p.hidden;
                        }
                    })
                    .build(k),
            )
            .child(col().grow(1.0))
            .child(
                Button::new("Cancel")
                    .variant(ButtonVariant::Ghost)
                    .control_size(ControlSize::Small)
                    .on_press(|s: &mut App| s.folder = None)
                    .build(k)
                    .key("folder-cancel"),
            )
            .child(
                Button::new("Start here")
                    .variant(ButtonVariant::Contrast)
                    .control_size(ControlSize::Small)
                    .disabled(!usable)
                    .on_press(|s: &mut App| s.use_folder())
                    .build(k)
                    .key("folder-use"),
            ),
    );
    let title = match s.machine(&picker.machine) {
        Some(machine) if s.machines.len() > 1 => format!("New session on {}", machine.label),
        _ => "New session in a folder".to_owned(),
    };
    Dialog::new("folder", title)
        .description("Choose the folder Claude works in.")
        .open(true)
        .width(560.0)
        .fit()
        .on_close(|s: &mut App| s.folder = None)
        .child(body)
        .build(k, layer);
}
