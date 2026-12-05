//! Cotta for macOS, on Rune (docs/next-generation/desktop.md). The core (connections, the API, event streams) runs
//! on its own runtime; this crate is the interface.
mod bridge;
mod setup;
mod state;
mod theme;
mod timeline;

use std::borrow::Cow;
use std::sync::Arc;

use cotta_core::api::SessionSummaryOccupiedStatus as Occupied;
use rune::{AppSpec, Chrome, Cx, El, KeyEvent, Tx, Waker, col, row, text};
use rune_kit::shell::{self, RowStatus, Sidebar, SidebarRow, SidebarToggle, SplitView, Toolbar};
use rune_kit::{Button, ButtonVariant, ControlSize, Kit, TextArea};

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
        SideRow::More(p) => SidebarRow::new("More…")
            .height(30.0)
            .depth(1)
            .subtitle_color(k.c.text_faint)
            .on_select(move |s: &mut App, _| bridge::load_more_sessions(s, p))
            .build(k),
    }
}

fn composer(s: &App, k: &Kit) -> El {
    let busy = s.busy();
    let action = if busy {
        Button::new("Stop")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut App| s.interrupt())
            .build(k)
            .key("stop")
    } else {
        Button::new(if s.sending { "Sending…" } else { "Send" })
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut App| s.send())
            .build(k)
            .key("send")
    };
    let mut footer = row().w_full().gap(8.0).items_center();
    if let Some(notice) = &s.notice {
        footer = footer.child(text(notice.clone()).font(k.ty.small).color(k.c.text_muted).truncate().shrink());
    }
    footer = footer.child(col().grow(1.0)).child(action);
    row().w_full().px(24.0).pb(16.0).justify_center().child(
        col()
            .w_full()
            .max_w(820.0)
            .padding(10.0)
            .gap(8.0)
            .radius(k.radius.lg)
            .fill(k.c.surface_raised)
            .border(1.0, k.c.border_base)
            .child(
                TextArea::new(&s.composer)
                    .plain()
                    .width(None)
                    .auto_grow(1, 10)
                    .placeholder("Ask Claude…")
                    .label("Message")
                    .on_edit(|s: &mut App| &mut s.composer)
                    .on_submit(|s: &mut App, _| s.send())
                    .build(k)
                    .key("composer"),
            )
            .child(footer),
    )
}

fn view(s: &App, cx: &mut Cx<App>) -> El {
    let dark = cx.system_dark();
    let k = theme::kit(dark);
    let x = theme::extra(dark);
    let main = if !s.machine_state.ready() && s.projects.is_empty() {
        setup::view(s, &k)
    } else {
        let mut main = col().key("main").w_full().h_full().min_h(0.0);
        if !s.machine_state.ready() {
            main = main.child(setup::banner(s, &k));
        }
        main = main.child(timeline::view(s, &k, &x));
        if s.selected.is_some() && matches!(s.timeline, Timeline::Ready(_)) {
            main = main.child(composer(s, &k));
        }
        main
    };
    let title = s
        .selected
        .as_deref()
        .and_then(|id| s.session(id))
        .map_or("Cotta".to_owned(), |session| session.title.clone());
    SplitView::new(main)
        .sidebar(&s.sidebar, |s: &mut App| &mut s.sidebar, sidebar(s, &k))
        .toolbar(Toolbar::new().title(title))
        .titlebar_inset(cx.titlebar_inset())
        .toolbar_in_panel()
        .sidebar_toggle(SidebarToggle::new().in_header())
        .build(&k)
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
