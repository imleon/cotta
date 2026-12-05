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
        let raw: Result<serde_json::Value, ClientError> = client
            .get(&format!("/api/v2/sessions/{}/timeline?limit=30", encode(&session_id)))
            .await;
        let page = match raw.and_then(|raw| decode_timeline(raw).map_err(|e| ClientError::Decode(e.to_string()))) {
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
