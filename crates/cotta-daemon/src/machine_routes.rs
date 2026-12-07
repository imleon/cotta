//! The machine itself (daemon-api.md §3.2): what runs here (`info`, Claude Code's status), the settings, the models
//! Claude Code offers, the directory picker for a first session, updating, and the machine's event stream (which
//! projects and sessions changed). Shaped as the v2 contract's `MachineInfoV2`, `SettingsV2`, `ModelCatalogV2`,
//! `DirectoryListingV2` and `MachineEventV2`.
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::history::projects;
use crate::server::{API_VERSIONS, ServerState, error, version};

/// Changes are gathered this long and sent once: a running turn changes its session many times a second.
const GATHER: Duration = Duration::from_millis(250);
/// At most this many subdirectories are listed.
const MAX_DIRECTORIES: usize = 2000;

pub fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route("/api/v2/machine/info", get(info))
        .route("/api/v2/machine/cli/recheck", post(recheck))
        .route("/api/v2/machine/settings", get(settings).patch(update_settings))
        .route("/api/v2/machine/models", get(models))
        .route("/api/v2/machine/models/refresh", post(refresh_models))
        .route("/api/v2/machine/directories", get(directories))
        .route("/api/v2/machine/update", get(update_status).post(start_update))
        .route("/api/v2/events", get(events))
}

/// Claude Code's status: found once, then kept until rechecked.
async fn cli_status(state: &ServerState, recheck: bool) -> Value {
    let mut status = state.claude_cli.lock().await;
    if recheck || status.is_none() {
        *status = Some(crate::claude_cli::probe(state.runtime.environment()).await);
    }
    status.clone().unwrap_or_default()
}

async fn info(State(state): State<Arc<ServerState>>) -> Response {
    Json(json!({
        "version": version(),
        "commit": option_env!("COTTA_COMMIT"),
        "apiVersions": API_VERSIONS,
        "uptimeSeconds": state.started.elapsed().as_secs(),
        "claudeCli": cli_status(&state, false).await,
        "updateInProgress": state.updater.in_progress(),
    }))
    .into_response()
}

async fn recheck(State(state): State<Arc<ServerState>>) -> Response {
    Json(cli_status(&state, true).await).into_response()
}

async fn settings(State(state): State<Arc<ServerState>>) -> Response {
    Json(state.settings.read()).into_response()
}

async fn update_settings(State(state): State<Arc<ServerState>>, body: Result<Json<Value>, JsonRejection>) -> Response {
    let Ok(Json(update)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_settings_update");
    };
    match state.settings.update(&update) {
        Ok(settings) => Json(settings).into_response(),
        Err(_) => error(StatusCode::BAD_REQUEST, "invalid_settings_update"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelsQuery {
    project_id: Option<String>,
}

/// The directory a project's models are asked in: the project's, else home.
async fn catalog_directory(state: &Arc<ServerState>, project_id: Option<String>) -> Result<PathBuf, Response> {
    let home = || PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    let Some(project_id) = project_id.filter(|p| !p.is_empty()) else {
        return Ok(home());
    };
    let history = state.history.clone();
    match tokio::task::spawn_blocking(move || history.project_path(&project_id)).await {
        Ok(Ok(Some(path))) => Ok(path),
        Ok(Ok(None)) => Err(error(StatusCode::NOT_FOUND, "project_not_found")),
        _ => Err(error(StatusCode::INTERNAL_SERVER_ERROR, "models_unavailable")),
    }
}

async fn ask_models(state: &Arc<ServerState>, project_id: Option<String>) -> Response {
    let cwd = match catalog_directory(state, project_id).await {
        Ok(cwd) => cwd,
        Err(response) => return response,
    };
    match state.runtime.query_models(cwd).await {
        Ok(catalog) => Json(catalog).into_response(),
        Err(failure) => {
            eprintln!("Asking Claude Code for its models: {failure:?}");
            error(StatusCode::SERVICE_UNAVAILABLE, failure.code())
        }
    }
}

/// The catalog Claude Code last reported; asked of it when there is none yet.
async fn models(State(state): State<Arc<ServerState>>, Query(query): Query<ModelsQuery>) -> Response {
    match state.settings.models() {
        Some(catalog) => Json(catalog).into_response(),
        None => ask_models(&state, query.project_id).await,
    }
}

async fn refresh_models(State(state): State<Arc<ServerState>>, Query(query): Query<ModelsQuery>) -> Response {
    ask_models(&state, query.project_id).await
}

#[derive(Deserialize)]
struct DirectoryQuery {
    path: Option<String>,
}

/// Whether a session can start in `path`: this user can read, write and enter it.
fn usable(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid C string; access() only reads it.
    unsafe { libc::access(c.as_ptr(), libc::R_OK | libc::W_OK | libc::X_OK) == 0 }
}

/// The subdirectories of `path` (home when none), as this user sees them: the picker for a first session.
pub fn list_directory(path: Option<&str>, home: &Path) -> Result<Value, (StatusCode, &'static str)> {
    let target = match path.filter(|p| !p.is_empty()) {
        Some(path) if !Path::new(path).is_absolute() => return Err((StatusCode::BAD_REQUEST, "invalid_path")),
        Some(path) => PathBuf::from(path),
        None => home.to_owned(),
    };
    let target = std::path::absolute(&target).unwrap_or(target);
    if !target.is_dir() {
        return Err((StatusCode::NOT_FOUND, "not_a_directory"));
    }
    let entries = std::fs::read_dir(&target).map_err(|_| (StatusCode::NOT_FOUND, "not_readable"))?;
    let mut directories: Vec<(bool, String, PathBuf)> = entries
        .flatten()
        .filter(|entry| {
            // A link to a directory counts as one; a broken link or a link to a file does not.
            entry.file_type().is_ok_and(|t| t.is_dir()) || std::fs::metadata(entry.path()).is_ok_and(|m| m.is_dir())
        })
        .map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.starts_with('.'), name, entry.path())
        })
        .collect();
    directories.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.to_lowercase().cmp(&b.1.to_lowercase())));
    let truncated = directories.len() > MAX_DIRECTORIES;
    directories.truncate(MAX_DIRECTORIES);
    Ok(json!({
        "path": target,
        "parent": target.parent(),
        "home": home,
        "projectId": projects::project_id(&target),
        "usable": usable(&target),
        "directories": directories
            .into_iter()
            .map(|(hidden, name, path)| json!({ "name": name, "path": path, "hidden": hidden }))
            .collect::<Vec<_>>(),
        "truncated": truncated,
    }))
}

async fn directories(Query(query): Query<DirectoryQuery>) -> Response {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    match tokio::task::spawn_blocking(move || list_directory(query.path.as_deref(), &home)).await {
        Ok(Ok(listing)) => Json(listing).into_response(),
        Ok(Err((status, code))) => error(status, code),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "directories_unavailable"),
    }
}

/// Updating from the app is not offered yet: the machine is updated by installing a release.
async fn update_status(State(state): State<Arc<ServerState>>) -> Response {
    Json(json!({ "inProgress": state.updater.in_progress(), "log": state.updater.log() })).into_response()
}

async fn start_update(State(state): State<Arc<ServerState>>, body: Result<Json<Value>, JsonRejection>) -> Response {
    let version = body.ok().and_then(|Json(body)| {
        let only_version = body.as_object().is_some_and(|o| o.len() == 1);
        body["version"]
            .as_str()
            .filter(|v| only_version && crate::update::is_release_version(v))
            .map(str::to_owned)
    });
    let Some(version) = version else {
        return error(StatusCode::BAD_REQUEST, "invalid_version");
    };
    match state.updater.start(&version) {
        Ok(()) => (StatusCode::ACCEPTED, Json(json!({ "status": "started", "version": version }))).into_response(),
        Err(crate::update::UpdateRefusal::Failed) => error(StatusCode::INTERNAL_SERVER_ERROR, "update_failed"),
        Err(refusal) => error(StatusCode::CONFLICT, refusal.code()),
    }
}

fn sse(value: Value) -> Result<Event, Infallible> {
    Ok(Event::default().data(value.to_string()))
}

/// What a gathered burst of changed sessions means for the app's lists: each session changed (or is gone), and so
/// did its project.
fn machine_events(state: &ServerState, sessions: Vec<String>) -> Vec<Value> {
    let mut projects: BTreeMap<String, ()> = BTreeMap::new();
    let mut events = Vec::new();
    for session_id in sessions {
        match state.history.project_of(&session_id) {
            Ok(Some(project_id)) => {
                projects.insert(project_id.clone(), ());
                events.push(json!({ "type": "session_changed", "projectId": project_id, "sessionId": session_id }));
            }
            Ok(None) => {
                if let Some(project_id) = state.history.forget(&session_id) {
                    projects.insert(project_id.clone(), ());
                    events.push(json!({ "type": "session_removed", "projectId": project_id, "sessionId": session_id }));
                }
            }
            Err(failure) => eprintln!("Session {session_id} changed: {failure:#}"),
        }
    }
    let mut out: Vec<Value> = projects
        .into_keys()
        .map(|project_id| json!({ "type": "project_changed", "projectId": project_id }))
        .collect();
    out.extend(events);
    out
}

/// `GET /api/v2/events`: `connected` first (a client re-reads everything after it), then what changed, gathered.
async fn events(State(state): State<Arc<ServerState>>) -> Response {
    let mut changes = state.history.live.changes();
    let (sender, receiver) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(64);
    let _ = sender.try_send(sse(json!({ "type": "connected", "epoch": state.epoch })));
    tokio::spawn(async move {
        loop {
            let first = match changes.recv().await {
                Ok(id) => Some(id),
                Err(RecvError::Lagged(_)) => None,
                Err(RecvError::Closed) => return,
            };
            let mut lagged = first.is_none();
            let mut sessions: Vec<String> = first.into_iter().collect();
            let gather = tokio::time::sleep(GATHER);
            tokio::pin!(gather);
            loop {
                tokio::select! {
                    _ = &mut gather => break,
                    next = changes.recv() => match next {
                        Ok(id) => if !sessions.contains(&id) { sessions.push(id) },
                        Err(RecvError::Lagged(_)) => lagged = true,
                        Err(RecvError::Closed) => return,
                    },
                    _ = sender.closed() => return,
                }
            }
            // Too much to follow: the client reads its lists again.
            let events = if lagged {
                vec![json!({ "type": "projects_changed" })]
            } else {
                let state = state.clone();
                match tokio::task::spawn_blocking(move || machine_events(&state, sessions)).await {
                    Ok(events) => events,
                    Err(_) => continue,
                }
            };
            for event in events {
                if sender.send(sse(event)).await.is_err() {
                    return;
                }
            }
        }
    });
    Sse::new(tokio_stream::wrappers::ReceiverStream::new(receiver))
        .keep_alive(KeepAlive::default())
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_subdirectories_visible_first() {
        let root = std::env::temp_dir().join(format!("cotta-dirs-{}", rand::random::<u64>()));
        for name in ["b", "A", ".hidden", "c/inner"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
        }
        std::fs::write(root.join("file"), "").unwrap();
        std::os::unix::fs::symlink(root.join("b"), root.join("link")).unwrap();
        let listing = list_directory(Some(root.to_str().unwrap()), &root).unwrap();
        let names: Vec<&str> = listing["directories"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["A", "b", "c", "link", ".hidden"]);
        assert_eq!(listing["usable"], true);
        serde_json::from_value::<cotta_protocol::DirectoryListingV2>(listing).expect("DirectoryListingV2");
        assert_eq!(list_directory(Some("relative"), &root).unwrap_err().1, "invalid_path");
        assert_eq!(
            list_directory(Some(root.join("file").to_str().unwrap()), &root).unwrap_err().1,
            "not_a_directory"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
