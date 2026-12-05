//! Cotta for macOS, on Rune (docs/next-generation/desktop.md). The core (connections, the API, event streams) runs
//! on its own runtime; this crate is the interface.
mod bridge;
mod composer;
mod folder;
mod machines;
mod setup;
mod state;
mod theme;
mod timeline;

use std::borrow::Cow;
use std::sync::Arc;

use cotta_core::api::SessionSummaryOccupiedStatus as Occupied;
use rune::{AppSpec, Chrome, Cx, El, KeyEvent, Tx, Waker, col};
use rune_kit::shell::{self, RowStatus, Sidebar, SidebarRow, SidebarToggle, SplitView, Toolbar};
use rune_kit::{ControlSize, IconButton, Kit};

use crate::state::{App, SideRow, Timeline};

fn sidebar(s: &App, k: &Kit) -> El {
    let kit = k.clone();
    Sidebar::new()
        .label("Sessions")
        .row_height(30.0)
        .virtual_rows(
            s.side_rows.len(),
            |s: &App, i| {
                Cow::Owned(match &s.side_rows[i] {
                    SideRow::Machine(m) => format!("machine:{}", s.machines[*m].id),
                    SideRow::Project(m, p) => format!("p:{}:{}", s.machines[*m].id, s.machines[*m].projects[*p].summary.id),
                    SideRow::New(m, p) => format!("n:{}:{}", s.machines[*m].id, s.machines[*m].projects[*p].summary.id),
                    SideRow::Session(m, p, j) => format!("s:{}:{}", s.machines[*m].id, s.machines[*m].projects[*p].sessions[*j].id),
                    SideRow::More(m, p) => format!("m:{}:{}", s.machines[*m].id, s.machines[*m].projects[*p].summary.id),
                    SideRow::Account(i) => format!("account:{}", s.account[*i].machine_id),
                })
            },
            move |s: &App, i| side_row(s, i, &kit),
        )
        .footer(machines::account_footer(s, k))
        .build(k)
}

fn side_row(s: &App, i: usize, k: &Kit) -> El {
    match s.side_rows[i].clone() {
        SideRow::Machine(m) => machines::sidebar_row(s, m, k),
        SideRow::Account(i) => machines::account_row(s, i, k),
        SideRow::Project(m, p) => {
            let project = &s.machines[m].projects[p];
            SidebarRow::new(format!("{} {}", if project.open { "▾" } else { "▸" }, project.summary.name))
                .height(30.0)
                .depth(1)
                .title_style(k.ty.small_medium)
                .on_select(move |s: &mut App, _| {
                    if let Some(project) = s.machines.get_mut(m).and_then(|m| m.projects.get_mut(p)) {
                        project.open = !project.open;
                    }
                    s.rebuild_side_rows();
                })
                .build(k)
        }
        SideRow::Session(m, p, j) => {
            let machine = &s.machines[m];
            let session = &machine.projects[p].sessions[j];
            let (machine_id, id) = (machine.id.clone(), session.id.clone());
            let mut r = SidebarRow::new(session.title.clone())
                .height(30.0)
                .depth(2)
                .selected(s.current == machine.id && s.selected.as_deref() == Some(session.id.as_str()));
            r = match session.occupied_status {
                Occupied::Busy => r.status(RowStatus::Busy),
                Occupied::Waiting => r.status(RowStatus::Attention),
                _ => r,
            };
            r.on_select(move |s: &mut App, _| s.select(machine_id.clone(), id.clone())).build(k)
        }
        SideRow::New(m, p) => {
            let machine = &s.machines[m];
            let project = &machine.projects[p];
            let (machine_id, id, name) = (machine.id.clone(), project.summary.id.clone(), project.summary.name.clone());
            let selected = s.current == machine.id && s.draft.as_ref().is_some_and(|d| d.project_id == id);
            SidebarRow::new("New session")
                .icon(&rune_kit::glyphs::PLUS)
                .height(30.0)
                .depth(2)
                .selected(selected)
                .subtitle_color(k.c.text_faint)
                .on_select(move |s: &mut App, _| s.new_session(machine_id.clone(), id.clone(), name.clone()))
                .build(k)
        }
        SideRow::More(m, p) => SidebarRow::new("More…")
            .height(30.0)
            .depth(2)
            .subtitle_color(k.c.text_faint)
            .on_select(move |s: &mut App, _| bridge::load_more_sessions(s, m, p))
            .build(k),
    }
}

fn view(s: &App, cx: &mut Cx<App>) -> El {
    let dark = cx.system_dark();
    let k = theme::kit(dark);
    let x = theme::extra(dark);
    if !matches!(s.cloud, cotta_core::cloud::CloudState::SignedIn { .. }) {
        return rune_kit::root(machines::sign_in_view(s, &k), Vec::new());
    }
    let mut layer = Vec::new();
    let here = s.here();
    let open = s.draft.is_some() || s.selected.is_some();
    let main = if let Some(id) = &s.account_view {
        machines::account_view(s, id, &k)
    } else if !open && here.without_claude() {
        setup::claude_view(here, &k)
    } else if !open && s.hidden(here) {
        machines::no_machine_view(s, &k)
    } else if !open && !here.state.ready() {
        setup::view(here, &k)
    } else {
        let mut main = col().key("main").w_full().h_full().min_h(0.0);
        if !here.state.ready() {
            main = main.child(setup::banner(here, &k));
        }
        main = match &s.draft {
            Some(draft) => main.child(timeline::placeholder(&k, &format!("New session in {}", draft.name))),
            None => {
                if !s.subagents.is_empty() {
                    main = main.child(timeline::subagent_bar(s, &k));
                }
                main.child(timeline::view(s, &k, &x))
            }
        };
        // A subagent is only read: what is sent goes to the session.
        if s.draft.is_some() || (s.selected.is_some() && matches!(s.timeline, Timeline::Ready(_)) && s.subagents.is_empty()) {
            main = main.child(composer::view(s, &k, &mut layer));
        }
        main
    };
    let title = match &s.draft {
        Some(draft) => format!("New session · {}", draft.name),
        None if !s.subagents.is_empty() => format!("Subagent · {}", s.subagents[s.subagents.len() - 1].title),
        None => s
            .selected
            .as_deref()
            .and_then(|id| s.session(id))
            .map_or("Cotta".to_owned(), |session| session.title.clone()),
    };
    folder::build(s, &k, &mut layer);
    machines::build(s, &k, &mut layer);
    let new = IconButton::new(&rune_kit::glyphs::FOLDER)
        .label("New session in a folder")
        .help("New session in a folder…")
        .control_size(ControlSize::Small)
        .disabled(!s.machines.iter().any(|m| m.state.ready() && !m.without_claude()))
        .on_press(|s: &mut App| s.open_folder_picker())
        .build(&k)
        .key("new-in-folder");
    let add = IconButton::new(&rune_kit::glyphs::PLUS)
        .label("Add a machine")
        .help("Add a machine over SSH…")
        .control_size(ControlSize::Small)
        .on_press(|s: &mut App| s.open_add_machine())
        .build(&k)
        .key("add-machine");
    let mut toolbar = Toolbar::new().title(title);
    if let Some(update) = update_button(s, &k) {
        toolbar = toolbar.trailing(update);
    }
    let base = SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut App| &mut s.sidebar, sidebar(s, &k))
        .toolbar(toolbar.trailing(add).trailing(new))
        .titlebar_inset(cx.titlebar_inset())
        .toolbar_in_panel()
        .sidebar_toggle(SidebarToggle::new().in_header())
        .build(&k);
    rune_kit::root(base, layer)
}

/// "Restart to update" once a new version is downloaded and checked.
fn update_button(s: &App, k: &Kit) -> Option<El> {
    use cotta_core::update::UpdateState;
    let (label, enabled, help) = match &s.update {
        UpdateState::Ready { version } => ("Restart to update", true, format!("Cotta {version} is ready")),
        UpdateState::Installing { version } => ("Updating…", false, format!("Starting Cotta {version}")),
        UpdateState::Failed { message } if message.contains("Move Cotta") || message.contains("didn't start") => {
            ("Update failed", false, message.clone())
        }
        _ => return None,
    };
    Some(
        rune_kit::Button::new(label)
            .variant(rune_kit::ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .disabled(!enabled)
            .help(help)
            .on_press(|s: &mut App| bridge::restart_to_update(s))
            .build(k)
            .key("restart-update"),
    )
}

fn on_key(s: &mut App, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if shell::is_sidebar_toggle(ev) {
        s.sidebar.toggle();
        return true;
    }
    // Esc leaves a subagent, unless something above the timeline (a menu, a dialog) takes it first.
    if ev.key == rune::Key::Escape
        && !s.subagents.is_empty()
        && s.menu.is_none()
        && s.adding.is_none()
        && s.removing.is_none()
        && s.folder.is_none()
    {
        s.close_subagent();
        return true;
    }
    false
}

fn setup_app(s: &mut App, waker: Waker) {
    s.image_cache = Some(Arc::new(rune::ImageCache::new(waker)));
}

fn main() {
    rune::prewarm_gpu();
    let open_url: Arc<dyn Fn(String) + Send + Sync> = Arc::new(|url: String| {
        let _ = std::process::Command::new("open").arg(url).spawn();
    });
    let core = match bridge::Core::start(open_url) {
        Ok(core) => Arc::new(core),
        Err(error) => {
            eprintln!("Cotta could not start: {error}");
            std::process::exit(1);
        }
    };
    let chrome = Chrome {
        full_size_content: true,
        traffic_lights: Some((16.0, 20.0)),
        drag_regions: true,
    };
    let spec = AppSpec {
        setup: Some(setup_app),
        on_key: Some(on_key),
        min_size: Some((720.0, 480.0)),
        ..AppSpec::new("Cotta", (1280.0, 820.0), || unreachable!(), view)
    };
    let app = rune::App::new(spec).chrome(chrome);
    let handle = app.handle();
    let init = (handle.clone(), core.clone());
    app.init(move || App::new(init.0, init.1))
        .on_ready(move |_| bridge::follow_directory(&core, handle.clone()))
        .run();
}
