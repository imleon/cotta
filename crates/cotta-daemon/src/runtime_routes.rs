//! Running sessions (daemon-api.md §3.4): `POST /api/v2/projects/:id/sessions` starts one with its first turn,
//! `POST /api/v2/sessions/:id/turns` submits the next; a turn is interrupted, and its permission requests and
//! questions answered, by their own endpoints. `GET /api/v2/sessions/:id` gives the session's running state (the same
//! that `state` events carry), and `PATCH` changes its options for the turns to come.
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use cotta_protocol::sessions::{PermissionDecision, QuestionAnswer, SubmitTurn, TurnOptions};

use crate::runtime::session::RuntimeError;
use crate::server::{ServerState, error};

type Body<T> = Result<Json<T>, JsonRejection>;

pub fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route("/api/v2/projects/{project_id}/sessions", post(create))
        .route("/api/v2/sessions/{session_id}", get(state).patch(options))
        .route("/api/v2/sessions/{session_id}/turns", post(submit))
        .route("/api/v2/sessions/{session_id}/interrupt", post(interrupt))
        .route("/api/v2/sessions/{session_id}/permissions/{request_id}", post(decide))
        .route("/api/v2/sessions/{session_id}/questions/{request_id}", post(answer))
}

fn failure(session_id: &str, failure: RuntimeError) -> Response {
    let status = match &failure {
        RuntimeError::SessionNotFound | RuntimeError::RequestNotFound => StatusCode::NOT_FOUND,
        RuntimeError::Busy | RuntimeError::External => StatusCode::CONFLICT,
        RuntimeError::InvalidTurnId | RuntimeError::InvalidAnswers | RuntimeError::InvalidUpdate => StatusCode::BAD_REQUEST,
        RuntimeError::Unavailable(reason) => {
            eprintln!("Session {session_id}: {reason}");
            StatusCode::SERVICE_UNAVAILABLE
        }
    };
    error(status, failure.code())
}

fn done(session_id: &str, result: Result<(), RuntimeError>) -> Response {
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => failure(session_id, e),
    }
}

/// Whether the session exists: Cotta runs it, or its transcript is there.
async fn exists(state: &ServerState, session_id: &str) -> bool {
    if state.runtime.knows(session_id) {
        return true;
    }
    let (history, id) = (state.history.clone(), session_id.to_owned());
    tokio::task::spawn_blocking(move || history.transcript(&id).is_some_and(|p| p.is_file()))
        .await
        .unwrap_or(false)
}

async fn create(State(state): State<Arc<ServerState>>, Path(project_id): Path<String>, body: Body<SubmitTurn>) -> Response {
    let Ok(Json(turn)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_turn");
    };
    let history = state.history.clone();
    let id = project_id.clone();
    let path = match tokio::task::spawn_blocking(move || history.project_path(&id)).await {
        Ok(Ok(Some(path))) => path,
        Ok(Ok(None)) => return error(StatusCode::NOT_FOUND, "project_not_found"),
        _ => return error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable"),
    };
    match state.runtime.create(&path, turn).await {
        Ok(accepted) => (StatusCode::CREATED, Json(accepted)).into_response(),
        Err(e) => failure(&project_id, e),
    }
}

async fn submit(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>, body: Body<SubmitTurn>) -> Response {
    let Ok(Json(turn)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_turn");
    };
    let cwd = if state.runtime.knows(&session_id) {
        None
    } else {
        let history = state.history.clone();
        let id = session_id.clone();
        match tokio::task::spawn_blocking(move || history.cwd(&id)).await {
            Ok(Ok(Some(cwd))) => Some(cwd),
            Ok(Ok(None)) => return error(StatusCode::NOT_FOUND, "session_not_found"),
            _ => return error(StatusCode::INTERNAL_SERVER_ERROR, "history_unavailable"),
        }
    };
    match state.runtime.submit(&session_id, cwd.as_deref(), turn).await {
        Ok(accepted) => Json(accepted).into_response(),
        Err(e) => failure(&session_id, e),
    }
}

async fn state(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>) -> Response {
    if !exists(&state, &session_id).await {
        return error(StatusCode::NOT_FOUND, "session_not_found");
    }
    Json(state.runtime.state(&session_id)).into_response()
}

async fn options(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>, body: Body<TurnOptions>) -> Response {
    let Ok(Json(options)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_options");
    };
    if !exists(&state, &session_id).await {
        return error(StatusCode::NOT_FOUND, "session_not_found");
    }
    Json(state.runtime.set_options(&session_id, options)).into_response()
}

async fn interrupt(State(state): State<Arc<ServerState>>, Path(session_id): Path<String>) -> Response {
    if !exists(&state, &session_id).await {
        return error(StatusCode::NOT_FOUND, "session_not_found");
    }
    done(&session_id, state.runtime.interrupt(&session_id).await)
}

async fn decide(
    State(state): State<Arc<ServerState>>,
    Path((session_id, request_id)): Path<(String, String)>,
    body: Body<PermissionDecision>,
) -> Response {
    let Ok(Json(decision)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_decision");
    };
    done(&session_id, state.runtime.decide(&session_id, &request_id, decision))
}

async fn answer(
    State(state): State<Arc<ServerState>>,
    Path((session_id, request_id)): Path<(String, String)>,
    body: Body<QuestionAnswer>,
) -> Response {
    let Ok(Json(answer)) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_answers");
    };
    done(&session_id, state.runtime.answer(&session_id, &request_id, answer))
}
