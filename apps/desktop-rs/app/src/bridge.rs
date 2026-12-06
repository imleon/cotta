//! Between the core (its tokio runtime, connections and streams) and the UI: work runs on the core's runtime and
//! its answers come back through `AppHandle::update`.
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use cotta_core::cli::DaemonCli;
use cotta_core::client::{ClientError, MachineClient, encode};
use cotta_core::directory::{Directory, Shared};
use cotta_core::identity::{ClientIdentity, default_store};
use cotta_core::machine::{MachineOptions, spawn_machine};
use cotta_core::state::MachineAction;
use cotta_core::timeline::{SessionTimeline, decode_event, decode_timeline};
use futures_util::StreamExt;
use rune::{AppHandle, ImageCache};

use crate::state::{App, Machine, Project, Timeline};

pub struct Core {
    pub runtime: tokio::runtime::Runtime,
    pub directory: Directory,
    /// None when this copy doesn't update itself (development, not in a bundle).
    pub updater: Option<Arc<cotta_core::update::Updater>>,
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
        let release = (!development && custom.is_none()).then(|| cotta_core::paths::app_version().to_owned());
        let host = hostname();
        let cloud = cotta_core::cloud::Cloud::new(
            cotta_core::cloud::cloud_url(),
            cotta_core::identity::store_for("cloud-token"),
            format!("Cotta on {host}"),
            identity.client_id.clone(),
            identity.public_key.clone(),
            open_url.clone(),
        );
        let local = spawn_machine(
            runtime.handle(),
            identity.clone(),
            MachineOptions {
                start_args: if custom.is_some() && development {
                    vec!["start".into()]
                } else {
                    vec!["service".into(), "install".into()]
                },
                cli: DaemonCli::local(custom.unwrap_or_else(cotta_core::paths::installed_cli)),
                label: "This Mac".into(),
                known_file: cotta_core::paths::data_dir().join("machines/local.json"),
                release: release.clone(),
                register_name: Some(host.clone()),
                open_url: open_url.clone(),
                account: cloud.clone(),
            },
        );
        let directory = Directory::start(
            Shared {
                runtime: runtime.handle().clone(),
                identity,
                data_dir: cotta_core::paths::data_dir(),
                // Machines elsewhere get the app's release; a development build has none to give.
                release: (!development).then(|| cotta_core::paths::app_version().to_owned()),
                open_url,
            },
            cloud,
            local,
        );
        let updater = cotta_core::update::Updater::new(&cotta_core::paths::data_dir());
        Ok(Core {
            runtime,
            directory,
            updater,
        })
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

/// Follows an install over SSH into the Add machine dialog.
pub fn follow_install(s: &App, install: &cotta_core::install::InstallHandle) {
    let (handle, mut state) = (s.handle.clone(), install.state.clone());
    s.core.runtime.spawn(async move {
        while state.changed().await.is_ok() {
            let current = state.borrow_and_update().clone();
            handle.update(move |s, _| s.install_changed(current));
        }
    });
}

/// Follows the directory (machines added, removed or renamed) and the sign-in into the app.
pub fn follow_directory(core: &Core, handle: AppHandle<App>) {
    let mut list = core.directory.list();
    let h = handle.clone();
    core.runtime.spawn(async move {
        loop {
            let entries = list.borrow_and_update().clone();
            h.update(move |s, _| s.machines_listed(entries));
            if list.changed().await.is_err() {
                return;
            }
        }
    });
    if let Some(updater) = &core.updater {
        updater.start(core.runtime.handle());
        let mut state = updater.state.subscribe();
        let h = handle.clone();
        core.runtime.spawn(async move {
            loop {
                let update = state.borrow_and_update().clone();
                h.update(move |s, _| s.update = update);
                if state.changed().await.is_err() {
                    return;
                }
            }
        });
    }
    let mut cloud = core.directory.cloud().state.subscribe();
    core.runtime.spawn(async move {
        loop {
            let state = cloud.borrow_and_update().clone();
            handle.update(move |s, _| s.cloud_changed(state));
            if cloud.changed().await.is_err() {
                return;
            }
        }
    });
}

/// Follows a machine's state into the app, until the machine is gone.
pub fn follow_machine(s: &App, machine: &Machine) {
    let mut state = machine.handle.state.clone();
    let (handle, id) = (s.handle.clone(), machine.id.clone());
    s.core.runtime.spawn(async move {
        loop {
            let current = state.borrow_and_update().clone();
            let id = id.clone();
            handle.update(move |s, _| s.machine_changed(&id, current));
            if state.changed().await.is_err() {
                return;
            }
        }
    });
}

/// A failed request to the current machine: one that can't be reached is reported lost, so it reconnects.
fn failed(s: &mut App, error: &ClientError) -> String {
    let current = s.current.clone();
    failed_on(s, &current, error)
}

fn failed_on(s: &mut App, machine: &str, error: &ClientError) -> String {
    if error.unreachable() {
        s.act_on(machine, MachineAction::Lost(error.to_string()));
    } else if matches!(error, ClientError::Refused(_)) {
        // The app lost access (revoked from the account, or the machine left it): its connection says so.
        s.act_on(machine, MachineAction::Retry);
    }
    error.to_string()
}

pub fn load_projects(s: &mut App, machine_id: &str) {
    let Some(client) = s.machine(machine_id).and_then(Machine::client) else {
        return;
    };
    let (handle, id) = (s.handle.clone(), machine_id.to_owned());
    s.core.runtime.spawn(async move {
        let projects = match client.projects(None).await {
            Ok(list) => list.items,
            Err(error) => {
                handle.update(move |s, _| {
                    let message = failed_on(s, &id, &error);
                    if let Some(machine) = s.machine_mut(&id) {
                        machine.projects_error = Some(message);
                    }
                    s.rebuild_side_rows();
                });
                return;
            }
        };
        let sessions = futures_util::future::join_all(projects.iter().map(|p| client.sessions(&p.id, 15, None))).await;
        handle.update(move |s, _| {
            let (is_current, nothing_open) = (s.current == id, s.selected.is_none() && s.draft.is_none());
            let Some(machine) = s.machine_mut(&id) else { return };
            let open: std::collections::HashSet<String> =
                machine.projects.iter().filter(|p| p.open).map(|p| p.summary.id.clone()).collect();
            let first_load = machine.projects.is_empty();
            machine.projects = projects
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
            machine.projects_error = None;
            let first = machine.projects.iter().find_map(|p| p.sessions.first()).map(|s| s.id.clone());
            s.rebuild_side_rows();
            s.session_models();
            // At launch, This Mac's newest session opens.
            if is_current
                && nothing_open
                && let Some(first) = first
            {
                s.select(id, first);
            }
        });
    });
}

pub fn load_more_sessions(s: &mut App, m: usize, p: usize) {
    let Some(machine) = s.machines.get(m) else { return };
    let (Some(client), Some(project)) = (machine.client(), machine.projects.get(p)) else {
        return;
    };
    let (project_id, Some(cursor)) = (project.summary.id.clone(), project.more.clone()) else {
        return;
    };
    let (handle, id) = (s.handle.clone(), machine.id.clone());
    s.core.runtime.spawn(async move {
        let result = client.sessions(&project_id, 30, Some(&cursor)).await;
        handle.update(move |s, _| {
            match result {
                Ok(list) => {
                    if let Some(project) = s
                        .machine_mut(&id)
                        .and_then(|m| m.projects.iter_mut().find(|p| p.summary.id == project_id))
                    {
                        project.sessions.extend(list.items);
                        project.more = list.next_cursor;
                    }
                }
                Err(error) => s.notice = Some(failed_on(s, &id, &error)),
            }
            s.rebuild_side_rows();
        });
    });
}

/// Loads the session's newest page, then applies its events from there; reconnects (resuming after the last event)
/// while the session stays selected (`s.watching` still holds `attempt`).
pub fn watch_session(s: &mut App, session_id: String, attempt: u64) {
    let Some(client) = s.client() else { return };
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
    let (Some(client), Some(session), Timeline::Ready(timeline)) = (s.client(), s.selected.clone(), &s.timeline) else {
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

/// An image of the session, or (with `agent`) of one of its subagents.
pub fn fetch_image(s: &App, client: Arc<MachineClient>, cache: Arc<ImageCache>, session: String, image_id: String, agent: Option<String>) {
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let mut path = format!("/api/v2/sessions/{}/images/{}", encode(&session), encode(&image_id));
        if let Some(agent) = agent {
            path.push_str(&format!("?agentId={}", encode(&agent)));
        }
        let Ok(bytes) = client.bytes(&path).await else {
            return;
        };
        handle.update(move |s, _| {
            s.images.insert(image_id, Some(cache.load_scaled(bytes, 320.0, 2.0)));
        });
    });
}

/// Reads a subagent's turns for the main pane.
pub fn load_subagent(s: &App, session: String, turn_id: String, agent_id: String) {
    let Some(client) = s.client() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client
            .subagent(&session, &turn_id, &agent_id)
            .await
            .map(|timeline| timeline.turns)
            .map_err(|e| format!("Could not read the subagent: {e}"));
        handle.update(move |s, _| s.subagent_loaded(&agent_id, result));
    });
}

/// Reads the whole text of a tool call's result.
pub fn load_tool_result(s: &App, session: String, turn_id: String, tool_use_id: String, key: String) {
    let Some(client) = s.client() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = match client.tool_result(&session, &turn_id, &tool_use_id).await {
            Ok(result) => crate::state::FullResult::Ready(result.text),
            Err(e) => crate::state::FullResult::Failed(format!("Could not read the whole result: {e}")),
        };
        handle.update(move |s, _| {
            s.results.insert(key, result);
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
pub fn load_settings(s: &App, machine_id: &str) {
    let Some(client) = s.machine(machine_id).and_then(Machine::client) else {
        return;
    };
    let (handle, id) = (s.handle.clone(), machine_id.to_owned());
    s.core.runtime.spawn(async move {
        if let Ok(settings) = client.settings().await {
            handle.update(move |s, _| {
                if let Some(machine) = s.machine_mut(&id) {
                    machine.settings = Some(settings);
                }
            });
        }
    });
}

/// Whether Claude Code is installed on the machine (`recheck`: looked for again, after installing it there).
pub fn load_claude(s: &App, machine_id: &str, recheck: bool) {
    let Some(client) = s.machine(machine_id).and_then(Machine::client) else {
        return;
    };
    let (handle, id) = (s.handle.clone(), machine_id.to_owned());
    s.core.runtime.spawn(async move {
        let status = if recheck {
            client.recheck_claude().await.ok()
        } else {
            client.info().await.ok().map(|info| info.claude_cli)
        };
        if let Some(status) = status {
            handle.update(move |s, _| {
                if let Some(machine) = s.machine_mut(&id) {
                    machine.claude = Some(status);
                }
            });
        }
    });
}

/// The models a project's sessions can use (the current machine's), once per project.
pub fn load_models(s: &mut App, project_id: String) {
    let id = s.current.clone();
    let Some(machine) = s.machine_mut(&id) else { return };
    let Some(client) = machine.client() else { return };
    if machine.models.contains_key(&project_id) {
        return;
    }
    machine.models.insert(project_id.clone(), Vec::new());
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        let result = client.models(Some(&project_id)).await;
        handle.update(move |s, _| {
            let Some(machine) = s.machine_mut(&id) else { return };
            match result {
                Ok(catalog) => {
                    machine.models.insert(project_id, catalog.models);
                }
                Err(_) => {
                    // Asked again next time the project's session opens.
                    machine.models.remove(&project_id);
                }
            }
        });
    });
}

/// Changes the session's title, mode, model or effort; the answer carries its new state.
pub fn patch_session(s: &App, session: String, patch: serde_json::Value) {
    let Some(client) = s.client() else { return };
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
    let Some(client) = s.client() else { return };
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
    let Some(client) = s.folder.as_ref().and_then(|p| s.machine(&p.machine)).and_then(Machine::client) else {
        return;
    };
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
                    let current = s.current.clone();
                    s.select(current.clone(), submission.session_id);
                    load_projects(s, &current);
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
    /// Sessions whose subagents changed.
    subagents: std::collections::HashSet<String>,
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
            E::SubagentsChanged { session_id, .. } => {
                self.subagents.insert(session_id);
            }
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
pub fn watch_machine(s: &App, machine_id: &str, generation: u64) {
    let Some(machine) = s.machine(machine_id) else { return };
    let Some(client) = machine.client() else { return };
    let (handle, current, id) = (s.handle.clone(), machine.watch.clone(), machine_id.to_owned());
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
                apply_changes(&client, &handle, &id, changes).await;
                if ended {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
}

async fn apply_changes(client: &Arc<MachineClient>, handle: &AppHandle<App>, machine_id: &str, mut changes: Changes) {
    if !changes.subagents.is_empty() {
        let sessions = std::mem::take(&mut changes.subagents);
        handle.update(move |s, _| {
            for session in &sessions {
                s.subagents_changed(session);
            }
        });
    }
    if !changes.all && changes.projects.is_empty() && changes.sessions.is_empty() && changes.removed.is_empty() {
        return;
    }
    let id = machine_id.to_owned();
    if changes.all {
        handle.update(move |s, _| load_projects(s, &id));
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
                Ok(list) => unknown |= !s.project_page(&id, &project_id, list),
                Err(error) if error.unreachable() => s.act_on(&id, MachineAction::Lost(error.to_string())),
                Err(_) => {}
            }
        }
        for detail in details.into_iter().flatten() {
            unknown |= !s.session_seen(&id, detail);
        }
        for (project_id, session_id) in removed {
            s.session_removed(&id, &project_id, &session_id);
        }
        if unknown {
            // A project this list hasn't got yet: the whole list is read again.
            load_projects(s, &id);
        } else {
            s.rebuild_side_rows();
        }
    });
}

/// Installs the staged update: the new version starts, and this one quits once it is up.
pub fn restart_to_update(s: &App) {
    let Some(updater) = s.core.updater.clone() else { return };
    let handle = s.handle.clone();
    s.core.runtime.spawn(async move {
        if updater.install().await.is_ok() {
            handle.quit();
        }
    });
}
