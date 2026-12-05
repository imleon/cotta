//! Between the core (its tokio runtime, connections and streams) and the UI: work runs on the core's runtime and
//! its answers come back through `AppHandle::update`.
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use cotta_core::cli::DaemonCli;
use cotta_core::client::{ClientError, MachineClient, encode};
use cotta_core::identity::{ClientIdentity, default_store};
use cotta_core::local::{LocalOptions, MachineHandle, spawn_local};
use cotta_core::state::MachineAction;
use cotta_core::timeline::{SessionTimeline, decode_event, decode_timeline};
use futures_util::StreamExt;
use rune::{AppHandle, ImageCache};

use crate::state::{App, Project, Timeline};

pub struct Core {
    pub runtime: tokio::runtime::Runtime,
    pub local: MachineHandle,
}

impl Core {
    pub fn start(open_url: Arc<dyn Fn(String) + Send + Sync>) -> Result<Core, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .thread_name("cotta-core")
            .build()
            .map_err(|e| e.to_string())?;
        let identity = Arc::new(ClientIdentity::load_or_create(default_store().as_ref()).map_err(|e| e.to_string())?);
        let development = cotta_core::paths::development();
        // A development build talks to this checkout's dev daemon when COTTA_DESKTOP_CLI names its command.
        let custom = std::env::var_os("COTTA_DESKTOP_CLI").map(std::path::PathBuf::from);
        let release = (!development && custom.is_none()).then(|| env!("CARGO_PKG_VERSION").to_owned());
        let host = hostname();
        let local = spawn_local(
            runtime.handle(),
            identity,
            LocalOptions {
                start_args: if custom.is_some() && development {
                    vec!["start".into()]
                } else {
                    vec!["service".into(), "install".into()]
                },
                cli: DaemonCli::local(custom.unwrap_or_else(cotta_core::paths::installed_cli)),
                label: "This Mac".into(),
                known_file: cotta_core::paths::data_dir().join("machines/local.json"),
                release,
                register_name: Some(host.clone()),
                client_name: format!("Cotta on {host}"),
                open_url,
            },
        );
        Ok(Core { runtime, local })
    }
}

fn hostname() -> String {
    std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "this Mac".into())
}

/// Follows the machine's state into the app.
pub fn follow_machine(core: &Core, handle: AppHandle<App>) {
    let mut state = core.local.state.clone();
    core.runtime.spawn(async move {
        loop {
            let current = state.borrow_and_update().clone();
            handle.update(move |s, _| s.machine_changed(current));
            if state.changed().await.is_err() {
                return;
            }
        }
    });
}

/// A failed request: a machine that can't be reached is reported lost, so it reconnects.
fn failed(s: &mut App, error: &ClientError) -> String {
    if error.unreachable() {
        s.act(MachineAction::Lost(error.to_string()));
    }
    error.to_string()
}

pub fn load_projects(s: &mut App) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let projects = match client.projects(None).await {
            Ok(list) => list.items,
            Err(error) => {
                handle.update(move |s, _| s.projects_error = Some(failed(s, &error)));
                return;
            }
        };
        let sessions = futures_util::future::join_all(projects.iter().map(|p| client.sessions(&p.id, 15, None))).await;
        handle.update(move |s, _| {
            let open: std::collections::HashSet<String> = s.projects.iter().filter(|p| p.open).map(|p| p.summary.id.clone()).collect();
            let first_load = s.projects.is_empty();
            s.projects = projects
                .into_iter()
                .zip(sessions)
                .enumerate()
                .map(|(i, (summary, sessions))| {
                    let (sessions, more) = sessions.map(|list| (list.items, list.next_cursor)).unwrap_or_default();
                    let open = if first_load { i < 3 } else { open.contains(&summary.id) };
                    Project {
                        summary,
                        sessions,
                        open,
                        more,
                    }
                })
                .collect();
            s.projects_error = None;
            s.rebuild_side_rows();
            s.session_models();
            if s.selected.is_none()
                && let Some(first) = s.projects.iter().find_map(|p| p.sessions.first()).map(|s| s.id.clone())
            {
                s.select(first);
            }
        });
    });
}

pub fn load_more_sessions(s: &mut App, p: usize) {
    let (Some(client), Some(project)) = (s.machine_state.client().cloned(), s.projects.get(p)) else {
        return;
    };
    let (project_id, Some(cursor)) = (project.summary.id.clone(), project.more.clone()) else {
        return;
    };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.sessions(&project_id, 30, Some(&cursor)).await;
        handle.update(move |s, _| {
            let Some(project) = s.projects.iter_mut().find(|p| p.summary.id == project_id) else {
                return;
            };
            match result {
                Ok(list) => {
                    project.sessions.extend(list.items);
                    project.more = list.next_cursor;
                }
                Err(error) => s.notice = Some(failed(s, &error)),
            }
            s.rebuild_side_rows();
        });
    });
}

/// Loads the session's newest page, then applies its events from there; reconnects (resuming after the last event)
/// while the session stays selected (`s.watching` still holds `attempt`).
pub fn watch_session(s: &mut App, session_id: String, attempt: u64) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let (handle, watching) = (s.handle.clone(), s.watching.clone());
    let current = move || watching.load(Ordering::Relaxed) == attempt;
    s.core.runtime.spawn(async move {
        // A session that was just created is not found until its transcript is written: asked again for a while.
        let mut tries = 0;
        let first = loop {
            let raw: Result<serde_json::Value, ClientError> = client
                .get(&format!("/api/v2/sessions/{}/timeline?limit=30", encode(&session_id)))
                .await;
            let page = raw.and_then(|raw| decode_timeline(raw).map_err(|e| ClientError::Decode(e.to_string())));
            match page {
                Err(ClientError::Api { status: 404, .. }) if tries < 20 && current() => {
                    tries += 1;
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                other => break other,
            }
        };
        let page = match first {
            Ok(page) => page,
            Err(error) => {
                handle.update_if(move |s, _| {
                    if s.attempt != attempt {
                        return false;
                    }
                    s.timeline = Timeline::Failed(failed(s, &error));
                    true
                });
                return;
            }
        };
        let mut last = page.seq;
        handle.update_if(move |s, tx| {
            if s.attempt != attempt {
                return false;
            }
            tx.instant();
            s.timeline_loaded(SessionTimeline::new(page));
            true
        });
        let path = format!("/api/v2/sessions/{}/events", encode(&session_id));
        while current() {
            if let Ok(mut events) = client.events(&path, Some(last.to_string())).await {
                while let Some(Ok(event)) = events.next().await {
                    if !current() {
                        return;
                    }
                    let Ok(decoded) = decode_event(&event.data) else { continue };
                    if let Some(id) = event.id.as_deref().and_then(|id| id.parse().ok()) {
                        last = id;
                    }
                    handle.update_if(move |s, _| {
                        if s.attempt != attempt {
                            return false;
                        }
                        s.event(decoded);
                        true
                    });
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

pub fn load_older(s: &mut App) {
    let (Some(client), Some(session), Timeline::Ready(timeline)) = (s.machine_state.client().cloned(), s.selected.clone(), &s.timeline)
    else {
        return;
    };
    let Some(cursor) = timeline.older.clone() else { return };
    if s.loading_older {
        return;
    }
    s.loading_older = true;
    let (handle, attempt) = (s.handle.clone(), s.attempt);
    s.core.runtime.spawn(async move {
        let raw: Result<serde_json::Value, ClientError> = client
            .get(&format!(
                "/api/v2/sessions/{}/timeline?limit=30&before={}",
                encode(&session),
                encode(&cursor)
            ))
            .await;
        let page = raw.and_then(|raw| decode_timeline(raw).map_err(|e| ClientError::Decode(e.to_string())));
        handle.update_if(move |s, _| {
            if s.attempt != attempt {
                return false;
            }
            match page {
                Ok(page) => s.older_loaded(page),
                Err(error) => {
                    s.loading_older = false;
                    s.notice = Some(failed(s, &error));
                }
            }
            true
        });
    });
}

pub fn fetch_image(s: &App, client: Arc<MachineClient>, cache: Arc<ImageCache>, session: String, image_id: String) {
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let Ok(bytes) = client
            .bytes(&format!("/api/v2/sessions/{}/images/{}", encode(&session), encode(&image_id)))
            .await
        else {
            return;
        };
        handle.update(move |s, _| {
            s.images.insert(image_id, Some(cache.load_scaled(bytes, 320.0, 2.0)));
        });
    });
}

pub fn send_turn(s: &App, client: Arc<MachineClient>, session: String, text: String) {
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.send_turn(&session, &text, None).await;
        handle.update(move |s, _| {
            s.sending = false;
            match result {
                Ok(_) => s.composer = rune::TextEdit::new(""),
                Err(error) => s.notice = Some(failed(s, &error)),
            }
        });
    });
}

pub fn interrupt(s: &App, client: Arc<MachineClient>, session: String) {
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        if let Err(error) = client.interrupt(&session).await {
            handle.update(move |s, _| s.notice = Some(failed(s, &error)));
        }
    });
}

/// The machine's settings (its defaults for new turns).
pub fn load_settings(s: &App) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        if let Ok(settings) = client.settings().await {
            handle.update(move |s, _| s.settings = Some(settings));
        }
    });
}

/// The models a project's sessions can use, once per project.
pub fn load_models(s: &mut App, project_id: String) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    if s.models.contains_key(&project_id) {
        return;
    }
    s.models.insert(project_id.clone(), Vec::new());
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.models(Some(&project_id)).await;
        handle.update(move |s, _| match result {
            Ok(catalog) => {
                s.models.insert(project_id, catalog.models);
            }
            Err(_) => {
                // Asked again next time the project's session opens.
                s.models.remove(&project_id);
            }
        });
    });
}

/// Changes the session's title, mode, model or effort; the answer carries its new state.
pub fn patch_session(s: &App, session: String, patch: serde_json::Value) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.patch_session(&session, patch).await;
        handle.update(move |s, _| match result {
            Ok(detail) => s.session_updated(detail),
            Err(error) => s.notice = Some(failed(s, &error)),
        });
    });
}

/// Answers a permission request or a question; the request leaves the session's state once the daemon has it.
pub fn answer(s: &App, session: String, request_id: String, question: bool, body: serde_json::Value) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = if question {
            client.answer_question(&session, &request_id, body).await
        } else {
            client.answer_permission(&session, &request_id, body).await
        };
        handle.update(move |s, _| {
            s.answering.remove(&request_id);
            if let Err(error) = result {
                s.notice = Some(failed(s, &error));
            }
        });
    });
}

/// Lists a folder on the machine for the folder picker (its home when `path` is None).
pub fn list_directory(s: &App, path: Option<String>) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.directories(path.as_deref()).await;
        handle.update(move |s, _| {
            let Some(picker) = s.folder.as_mut() else { return };
            picker.loading = false;
            match result {
                Ok(listing) => {
                    picker.path = rune::TextEdit::new(&listing.path);
                    picker.listing = Some(listing);
                    picker.error = None;
                }
                Err(error) => picker.error = Some(error.to_string()),
            }
        });
    });
}

/// Starts a new session in a project with its first message.
pub fn create_session(s: &App, client: Arc<MachineClient>, project_id: String, text: String) {
    let handle = s.handle.clone();
    let session = uuid::Uuid::new_v4().to_string();
    s.core.runtime.spawn(async move {
        let result = client.send_turn(&session, &text, Some(&project_id)).await;
        handle.update(move |s, _| {
            s.sending = false;
            match result {
                Ok(submission) => {
                    s.composer = rune::TextEdit::new("");
                    s.draft = None;
                    s.select(submission.session_id);
                    load_projects(s);
                }
                Err(error) => s.notice = Some(failed(s, &error)),
            }
        });
    });
}

/// What a burst of machine events asks to re-read.
#[derive(Default)]
struct Changes {
    all: bool,
    projects: std::collections::HashSet<String>,
    sessions: std::collections::HashMap<String, String>,
    removed: Vec<(String, String)>,
}

impl Changes {
    fn add(&mut self, event: cotta_core::api::MachineEventV2) {
        use cotta_core::api::MachineEventV2 as E;
        match event {
            E::Connected { .. } | E::ProjectsChanged => self.all = true,
            E::ProjectChanged { project_id } => {
                self.projects.insert(project_id);
            }
            E::SessionChanged { project_id, session_id } => {
                self.sessions.insert(session_id, project_id);
            }
            E::SessionRemoved { project_id, session_id } => self.removed.push((project_id, session_id)),
            E::SubagentsChanged { .. } => {}
        }
    }
}

fn gather_event(data: &str, changes: &mut Changes, connected_before: &mut bool) {
    // An event this app doesn't know (from a newer daemon) is passed over.
    let Ok(event) = serde_json::from_str::<cotta_core::api::MachineEventV2>(data) else {
        return;
    };
    // The first stream's hello needs nothing: the lists were just read.
    if matches!(event, cotta_core::api::MachineEventV2::Connected { .. }) && !std::mem::replace(connected_before, true) {
        return;
    }
    changes.add(event);
}

/// Sessions re-read one by one in a burst; past this their projects' first pages are re-read instead.
const SESSION_READS: usize = 12;

/// Follows the machine's changes (`/api/v2/events`) while `generation` is current, keeping the sidebar's lists and
/// states fresh. Events come in bursts while a turn runs: each burst is gathered for a moment and read once. A
/// reconnect re-reads everything, since what happened while away is unknown.
pub fn watch_machine(s: &App, generation: u64) {
    let Some(client) = s.machine_state.client().cloned() else { return };
    let (handle, current) = (s.handle.clone(), s.machine_watch.clone());
    let live = move || current.load(Ordering::Relaxed) == generation;
    s.core.runtime.spawn(async move {
        let mut connected_before = false;
        while live() {
            let Ok(events) = client.events("/api/v2/events", None).await else {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            };
            let mut events = Box::pin(events);
            loop {
                // A quiet stream is checked now and then, so one for a client that is gone doesn't stay open.
                let next = tokio::select! {
                    next = events.next() => next,
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {
                        if !live() {
                            return;
                        }
                        continue;
                    }
                };
                let Some(Ok(first)) = next else { break };
                let mut changes = Changes::default();
                gather_event(&first.data, &mut changes, &mut connected_before);
                let gather = tokio::time::sleep(Duration::from_millis(300));
                tokio::pin!(gather);
                let ended = loop {
                    tokio::select! {
                        _ = &mut gather => break false,
                        next = events.next() => match next {
                            Some(Ok(event)) => gather_event(&event.data, &mut changes, &mut connected_before),
                            _ => break true,
                        },
                    }
                };
                if !live() {
                    return;
                }
                apply_changes(&client, &handle, changes).await;
                if ended {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

async fn apply_changes(client: &Arc<MachineClient>, handle: &AppHandle<App>, mut changes: Changes) {
    if !changes.all && changes.projects.is_empty() && changes.sessions.is_empty() && changes.removed.is_empty() {
        return;
    }
    if changes.all {
        handle.update(|s, _| load_projects(s));
        return;
    }
    if changes.sessions.len() > SESSION_READS {
        changes.projects.extend(changes.sessions.drain().map(|(_, project)| project));
    }
    changes.sessions.retain(|_, project| !changes.projects.contains(project));
    let projects: Vec<String> = changes.projects.into_iter().collect();
    let pages = futures_util::future::join_all(projects.iter().map(|p| client.sessions(p, 15, None))).await;
    let sessions: Vec<String> = changes.sessions.into_keys().collect();
    let details = futures_util::future::join_all(sessions.iter().map(|id| client.session(id))).await;
    let removed = changes.removed;
    handle.update(move |s, _| {
        let mut unknown = false;
        for (project_id, page) in projects.into_iter().zip(pages) {
            match page {
                Ok(list) => unknown |= !s.project_page(&project_id, list),
                Err(error) if error.unreachable() => s.act(MachineAction::Lost(error.to_string())),
                Err(_) => {}
            }
        }
        for detail in details.into_iter().flatten() {
            unknown |= !s.session_seen(detail);
        }
        for (project_id, session_id) in removed {
            s.session_removed(&project_id, &session_id);
        }
        if unknown {
            // A project this list hasn't got yet: the whole list is read again.
            load_projects(s);
        } else {
            s.rebuild_side_rows();
        }
    });
}
