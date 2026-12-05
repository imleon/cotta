//! Cotta for macOS, on Rune (docs/next-generation/desktop.md). The core (connections, the API, event streams) runs
//! on its own runtime; this crate is the interface.
mod bridge;
mod composer;
mod folder;
mod setup;
mod state;
mod theme;
mod timeline;

use std::borrow::Cow;
use std::sync::Arc;

use cotta_core::api::SessionSummaryOccupiedStatus as Occupied;
use rune::{AppSpec, Chrome, Cx, El, KeyEvent, Tx, Waker, col, text};
use rune_kit::shell::{self, RowStatus, Sidebar, SidebarRow, SidebarToggle, SplitView, Toolbar};
use rune_kit::{ControlSize, IconButton, Kit};

use crate::state::{App, SideRow, Timeline};

fn sidebar(s: &App, k: &Kit) -> El {
    let kit = k.clone();
    let header = text(match &s.projects_error {
        Some(error) => error.clone(),
        None => "This Mac".to_owned(),
    })
    .font(k.ty.small_medium)
    .color(k.c.text_faint)
    .truncate()
    .px(12.0)
    .py(6.0);
    Sidebar::new()
        .label("Sessions")
        .header(header)
        .row_height(30.0)
        .virtual_rows(
            s.side_rows.len(),
            |s: &App, i| {
                Cow::Owned(match &s.side_rows[i] {
                    SideRow::Project(p) => format!("p:{}", s.projects[*p].summary.id),
                    SideRow::New(p) => format!("n:{}", s.projects[*p].summary.id),
                    SideRow::Session(p, j) => format!("s:{}", s.projects[*p].sessions[*j].id),
                    SideRow::More(p) => format!("m:{}", s.projects[*p].summary.id),
                })
            },
            move |s: &App, i| side_row(s, i, &kit),
        )
        .build(k)
}

fn side_row(s: &App, i: usize, k: &Kit) -> El {
    match s.side_rows[i].clone() {
        SideRow::Project(p) => {
            let project = &s.projects[p];
            SidebarRow::new(format!("{} {}", if project.open { "▾" } else { "▸" }, project.summary.name))
                .height(30.0)
                .title_style(k.ty.small_medium)
                .on_select(move |s: &mut App, _| {
                    if let Some(project) = s.projects.get_mut(p) {
                        project.open = !project.open;
                    }
                    s.rebuild_side_rows();
                })
                .build(k)
        }
        SideRow::Session(p, j) => {
            let session = &s.projects[p].sessions[j];
            let id = session.id.clone();
            let mut r = SidebarRow::new(session.title.clone())
                .height(30.0)
                .depth(1)
                .selected(s.selected.as_deref() == Some(session.id.as_str()));
            r = match session.occupied_status {
                Occupied::Busy => r.status(RowStatus::Busy),
                Occupied::Waiting => r.status(RowStatus::Attention),
                _ => r,
            };
            r.on_select(move |s: &mut App, _| s.select(id.clone())).build(k)
        }
        SideRow::New(p) => {
            let project = &s.projects[p];
            let (id, name) = (project.summary.id.clone(), project.summary.name.clone());
            let selected = s.draft.as_ref().is_some_and(|d| d.project_id == id);
            SidebarRow::new("New session")
                .icon(&rune_kit::glyphs::PLUS)
                .height(30.0)
                .depth(1)
                .selected(selected)
                .subtitle_color(k.c.text_faint)
                .on_select(move |s: &mut App, _| s.new_session(id.clone(), name.clone()))
                .build(k)
        }
        SideRow::More(p) => SidebarRow::new("More…")
            .height(30.0)
            .depth(1)
            .subtitle_color(k.c.text_faint)
            .on_select(move |s: &mut App, _| bridge::load_more_sessions(s, p))
            .build(k),
    }
}

fn view(s: &App, cx: &mut Cx<App>) -> El {
    let dark = cx.system_dark();
    let k = theme::kit(dark);
    let x = theme::extra(dark);
    let mut layer = Vec::new();
    let main = if !s.machine_state.ready() && s.projects.is_empty() {
        setup::view(s, &k)
    } else {
        let mut main = col().key("main").w_full().h_full().min_h(0.0);
        if !s.machine_state.ready() {
            main = main.child(setup::banner(s, &k));
        }
        main = match &s.draft {
            Some(draft) => main.child(timeline::placeholder(&k, &format!("New session in {}", draft.name))),
            None => main.child(timeline::view(s, &k, &x)),
        };
        if s.draft.is_some() || (s.selected.is_some() && matches!(s.timeline, Timeline::Ready(_))) {
            main = main.child(composer::view(s, &k, &mut layer));
        }
        main
    };
    let title = match &s.draft {
        Some(draft) => format!("New session · {}", draft.name),
        None => s
            .selected
            .as_deref()
            .and_then(|id| s.session(id))
            .map_or("Cotta".to_owned(), |session| session.title.clone()),
    };
    folder::build(s, &k, &mut layer);
    let new = IconButton::new(&rune_kit::glyphs::FOLDER)
        .label("New session in a folder")
        .help("New session in a folder…")
        .control_size(ControlSize::Small)
        .disabled(!s.machine_state.ready())
        .on_press(|s: &mut App| s.open_folder_picker())
        .build(&k)
        .key("new-in-folder");
    let base = SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut App| &mut s.sidebar, sidebar(s, &k))
        .toolbar(Toolbar::new().title(title).trailing(new))
        .titlebar_inset(cx.titlebar_inset())
        .toolbar_in_panel()
        .sidebar_toggle(SidebarToggle::new().in_header())
        .build(&k);
    rune_kit::root(base, layer)
}

fn on_key(s: &mut App, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if shell::is_sidebar_toggle(ev) {
        s.sidebar.toggle();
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
        .on_ready(move |_| bridge::follow_machine(&core, handle.clone()))
        .run();
}
