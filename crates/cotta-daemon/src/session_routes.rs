//! The session history (daemon-api.md §3.3, §3.4, §4.1): `GET /api/v2/projects` and
//! `GET /api/v2/projects/:id/sessions` list them, newest first, a keyset page at a time;
//! `GET /api/v2/sessions/:id/timeline` gives a page of turns with the `seq` it shows, and
//! `GET /api/v2/sessions/:id/events` the events after that `seq` as server-sent events (`id: <seq>`,
//! `data: <TimelineEvent>`). A client that cannot be brought up to date gets `{"type":"reset"}` and reads the timeline
//! again.
use std::convert::Infallible;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router, routing::get};
use cotta_protocol::timeline::TimelineEvent;
use serde::Deserialize;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;

use crate::history::live::Resume;
use crate::history::sessions::ListError;
use crate::server::{ServerState, error};

pub const DEFAULT_PAGE: usize = 20;
pub const MAX_PAGE: usize = 100;

pub fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route("/api/v2/projects", get(projects))
        .route("/api/v2/projects/{project_id}/sessions", get(sessions))
        .route("/api/v2/sessions/{session_id}/timeline", get(timeline))
        .route("/api/v2/sessions/{session_id}/events", get(events))
        .route(
            "/api/v2/sessions/{session_id}/turns/{turn_id}/blocks/{block_id}/result",
            get(result),
        )
}

async fn result(State(state): State<Arc<ServerState>>, Path((session_id, turn_id, block_id)): Path<(String, String, String)>) -> Response {
    let history = state.history.clone();
    let id = session_id.clone();
    match tokio::task::spawn_blocking(move || history.result(&id, &turn_id, &block_id)).await {
        Ok(Ok(Some(Some(result)))) => Json(result).into_response(),
        Ok(Ok(Some(None))) => error(StatusCode::NOT_FOUND, "result_not_found"),
        Ok(Ok(None)) => error(StatusCode::NOT_FOUND, "session_not_found"),
        Ok(Err(failure)) => {
            eprintln!("Result in {session_id}: {failure:#}");
            error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable")
        }
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable"),
    }
}

#[derive(Deserialize)]
struct ListQuery {
    cursor: Option<String>,
    limit: Option<usize>,
}

fn list_response<T: serde::Serialize>(read: Result<Result<T, ListError>, tokio::task::JoinError>) -> Response {
    match read {
        Ok(Ok(list)) => Json(list).into_response(),
        Ok(Err(ListError::ProjectNotFound)) => error(StatusCode::NOT_FOUND, "project_not_found"),
        Ok(Err(ListError::InvalidCursor)) => error(StatusCode::BAD_REQUEST, "invalid_cursor"),
        Ok(Err(ListError::Failed(failure))) => {
            eprintln!("Listing sessions: {failure:#}");
            error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable")
        }
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable"),
    }
}

async fn projects(State(state): State<Arc<ServerState>>, Query(query): Query<ListQuery>) -> Response {
    let limit = query.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let history = state.history.clone();
    list_response(tokio::task::spawn_blocking(move || history.projects(query.cursor.as_deref(), limit)).await)
}

async fn sessions(State(state): State<Arc<ServerState>>, Path(project_id): Path<String>, Query(query): Query<ListQuery>) -> Response {
    let limit = query.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let history = state.history.clone();
    list_response(tokio::task::spawn_blocking(move || history.sessions(&project_id, query.cursor.as_deref(), limit)).await)
}

#[derive(Deserialize)]
struct TimelineQuery {
    before: Option<String>,
    limit: Option<usize>,
}

async fn timeline(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>, Query(query): Query<TimelineQuery>) -> Response {
    let limit = query.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);
    let history = state.history.clone();
    let id = session_id.clone();
    let read = tokio::task::spawn_blocking(move || {
        let page = history.timeline(&id, query.before.as_deref(), limit)?;
        let exists = page.is_some() || history.transcript(&id).is_some();
        anyhow::Ok((page, exists))
    })
    .await;
    match read {
        Ok(Ok((Some(page), _))) => Json(page).into_response(),
        Ok(Ok((None, true))) => error(StatusCode::NOT_FOUND, "turn_not_found"),
        Ok(Ok((None, false))) => error(StatusCode::NOT_FOUND, "session_not_found"),
        Ok(Err(failure)) => {
            eprintln!("Timeline of {session_id}: {failure:#}");
            error(StatusCode::INTERNAL_SERVER_ERROR, "timeline_unavailable")
        }
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "timeline_unavailable"),
    }
}

fn sse_event(epoch: u64, seq: u64, event: &TimelineEvent) -> Result<Event, Infallible> {
    Ok(Event::default()
        .id(format!("{epoch}-{seq}"))
        .data(serde_json::to_string(event).unwrap_or_default()))
}

async fn events(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>, headers: HeaderMap) -> Response {
    let last_event_id = headers.get("last-event-id").and_then(|v| v.to_str().ok()).map(str::to_owned);
    let history = state.history.clone();
    let id = session_id.clone();
    let follower = match tokio::task::spawn_blocking(move || history.follow(&id)).await {
        Ok(Ok(Some(follower))) => follower,
        Ok(Ok(None)) => return error(StatusCode::NOT_FOUND, "session_not_found"),
        _ => return error(StatusCode::INTERNAL_SERVER_ERROR, "events_unavailable"),
    };
    // Subscribed before looking at what to replay, under the follower's lock: no event falls between the two.
    let (epoch, first, after, receiver) = {
        let follower = follower.lock().unwrap();
        let receiver = follower.subscribe();
        let (epoch, current) = (follower.epoch, follower.latest());
        let first: Vec<Result<Event, Infallible>> = match follower.resume(last_event_id.as_deref()) {
            Resume::Replay(events) => events.iter().map(|(seq, event)| sse_event(epoch, *seq, event)).collect(),
            Resume::Reset => vec![sse_event(epoch, current, &TimelineEvent::Reset)],
        };
        (epoch, first, current, receiver)
    };
    let live = BroadcastStream::new(receiver).filter_map(move |item| match item {
        Ok((seq, event)) if seq > after => Some(sse_event(epoch, seq, &event)),
        Ok(_) => None,
        // Too far behind to catch up: read the timeline again.
        Err(_) => Some(sse_event(epoch, after, &TimelineEvent::Reset)),
    });
    Sse::new(tokio_stream::iter(first).chain(live))
        .keep_alive(KeepAlive::default())
        .into_response()
}
