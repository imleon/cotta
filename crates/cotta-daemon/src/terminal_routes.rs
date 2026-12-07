//! Terminals (daemon-api.md §3.5, `cotta_protocol::terminals`): for the account's apps only. A web page can neither
//! set `Authorization` on a WebSocket nor leave out `Origin`, so any request carrying `Origin` is refused, and a page
//! never reaches a shell. The app's access is checked again on every message and every minute: an app revoked while
//! a terminal is open loses it.
use std::sync::Arc;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use cotta_protocol::terminals::{CreateTerminal, TerminalInput, TerminalNotice, close};
use serde_json::json;

use crate::runtime::terminal::{Attachment, Output, TerminalError};
use crate::server::{ServerState, error};

/// The largest message an app may send (input, a resize).
const MAX_MESSAGE: usize = 64 * 1024;
const MAX_DIMENSION: u16 = 1000;
const TRUST_RECHECK: Duration = Duration::from_secs(60);

pub fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route("/api/v2/terminals", get(list).post(create))
        .route("/api/v2/terminals/{terminal_id}", delete(remove))
        .route("/api/v2/terminals/{terminal_id}/ws", get(socket))
}

fn from_app(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::ORIGIN)
}

fn failure(failure: TerminalError) -> Response {
    let status = match &failure {
        TerminalError::InvalidCwd => StatusCode::BAD_REQUEST,
        TerminalError::TooMany => StatusCode::CONFLICT,
        TerminalError::NotFound => StatusCode::NOT_FOUND,
        TerminalError::Unavailable(reason) => {
            eprintln!("Starting a terminal: {reason}");
            StatusCode::SERVICE_UNAVAILABLE
        }
    };
    error(status, failure.code())
}

async fn list(State(state): State<Arc<ServerState>>, headers: HeaderMap) -> Response {
    if !from_app(&headers) {
        return error(StatusCode::FORBIDDEN, "terminal_requires_app");
    }
    Json(json!({ "items": state.terminals.list() })).into_response()
}

async fn create(State(state): State<Arc<ServerState>>, headers: HeaderMap, body: Result<Json<CreateTerminal>, JsonRejection>) -> Response {
    if !from_app(&headers) {
        return error(StatusCode::FORBIDDEN, "terminal_requires_app");
    }
    let fits = |d: Option<u16>| d.is_none_or(|d| (1..=MAX_DIMENSION).contains(&d));
    let Some(Json(body)) = body.ok().filter(|Json(b)| fits(b.cols) && fits(b.rows)) else {
        return error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    match state.terminals.create(body.cwd.as_deref(), body.cols, body.rows).await {
        Ok(info) => (StatusCode::CREATED, Json(info)).into_response(),
        Err(e) => failure(e),
    }
}

async fn remove(State(state): State<Arc<ServerState>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    if !from_app(&headers) {
        return error(StatusCode::FORBIDDEN, "terminal_requires_app");
    }
    match state.terminals.close(&id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => failure(e),
    }
}

async fn socket(State(state): State<Arc<ServerState>>, headers: HeaderMap, Path(id): Path<String>, upgrade: WebSocketUpgrade) -> Response {
    if !from_app(&headers) {
        return error(StatusCode::FORBIDDEN, "terminal_requires_app");
    }
    // The middleware let it through: the session is there.
    let header = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let Some(session) = crate::auth::bearer_token(header).and_then(|token| state.authenticator.check(token).ok()) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let attachment = match state.terminals.attach(&id).await {
        Ok(attachment) => attachment,
        Err(e) => return failure(e),
    };
    upgrade
        .max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| serve(socket, attachment, state, session))
}

fn closing(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// Carries a terminal over a WebSocket until either side ends.
async fn serve(mut socket: WebSocket, mut attachment: Attachment, state: Arc<ServerState>, session: crate::auth::ClientSession) {
    // Held to the end: while it lives, the terminal shows as attached.
    let (reader, writer) = (&mut attachment.reader, &mut attachment.writer);
    // The app's access, not its session token, which it renews while the socket stays open.
    let trusted = || state.authenticator.still_allowed(&session);
    let mut recheck = tokio::time::interval(TRUST_RECHECK);
    recheck.tick().await;
    loop {
        tokio::select! {
            output = reader.next() => match output {
                Ok(Some(Output::Bytes(bytes))) => {
                    if socket.send(Message::Binary(bytes.into())).await.is_err() {
                        return;
                    }
                }
                Ok(Some(Output::Exited(exit))) => {
                    let notice = TerminalNotice::Exit { exit_code: exit.code, signal: exit.signal };
                    let _ = socket.send(Message::Text(serde_json::to_string(&notice).unwrap_or_default().into())).await;
                    let _ = socket.send(closing(1000, "terminal exited")).await;
                    return;
                }
                // The shim let this connection go: another opened the terminal.
                Ok(None) | Err(_) => {
                    let _ = socket.send(closing(close::OPENED_ELSEWHERE, "terminal opened elsewhere")).await;
                    return;
                }
            },
            message = socket.recv() => {
                if !trusted() {
                    let _ = socket.send(closing(close::CLIENT_REVOKED, "client revoked")).await;
                    return;
                }
                let written = match message {
                    Some(Ok(Message::Text(text))) => match serde_json::from_str::<TerminalInput>(&text) {
                        Ok(TerminalInput::Input { data }) => writer.input(data.as_bytes()).await,
                        Ok(TerminalInput::Resize { cols, rows })
                            if (1..=MAX_DIMENSION).contains(&cols) && (1..=MAX_DIMENSION).contains(&rows) =>
                        {
                            writer.resize(cols, rows).await
                        }
                        _ => {
                            let _ = socket.send(closing(1003, "invalid terminal message")).await;
                            return;
                        }
                    },
                    Some(Ok(Message::Binary(_))) => {
                        let _ = socket.send(closing(1003, "invalid terminal message")).await;
                        return;
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(()),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                };
                if written.is_err() {
                    let _ = socket.send(closing(close::ENDED, "terminal ended")).await;
                    return;
                }
            },
            _ = recheck.tick() => {
                if !trusted() {
                    let _ = socket.send(closing(close::CLIENT_REVOKED, "client revoked")).await;
                    return;
                }
            }
        }
    }
}
