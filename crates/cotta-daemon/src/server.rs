//! The Machine API v2 the account's apps use (docs/next-generation/daemon-api.md), served over the direct listeners'
//! TLS. Everything but health and opening a session needs a session token of an app of the account. Errors are
//! `{ "error": { "code", "message" } }`.
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::auth::{AuthFailure, Authenticator, SessionRefusal, SessionRequest, bearer_token};

/// Route versions this daemon serves: 2 is `/api/v2/*`.
pub const API_VERSIONS: [u32; 1] = [2];

/// The daemon's release version: set by the release build (`COTTA_VERSION`), else the crate's.
pub fn version() -> &'static str {
    option_env!("COTTA_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub struct Machine {
    pub public_key: String,
    pub fingerprint: String,
}

pub struct ServerState {
    pub authenticator: Authenticator,
    pub machine: Machine,
}

/// A v2 error response.
pub fn error(status: StatusCode, code: &str) -> Response {
    let body = json!({ "error": { "code": code, "message": code.replace('_', " ") } });
    (status, Json(body)).into_response()
}

pub fn router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/api/v2/machine/health", get(health))
        .route("/api/v2/auth/challenge", post(challenge))
        .route("/api/v2/auth/session", post(open_session).get(current_session))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
        .layer(middleware::from_fn_with_state(state.clone(), require_session))
        .with_state(state)
}

/// Only health and opening a session answer without a token.
fn is_public(method: &Method, path: &str) -> bool {
    path == "/api/v2/machine/health" || path == "/api/v2/auth/challenge" || (path == "/api/v2/auth/session" && method == Method::POST)
}

async fn require_session(State(state): State<Arc<ServerState>>, request: Request, next: Next) -> Response {
    if is_public(request.method(), request.uri().path()) {
        return next.run(request).await;
    }
    match session_of(&state, request.headers()) {
        Ok(_) => next.run(request).await,
        Err(failure) => error(StatusCode::UNAUTHORIZED, failure.code()),
    }
}

fn session_of(state: &ServerState, headers: &HeaderMap) -> Result<crate::auth::ClientSession, AuthFailure> {
    let header = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let token = bearer_token(header).ok_or(AuthFailure::Unauthorized)?;
    state.authenticator.check(token)
}

async fn health() -> Response {
    Json(json!({ "ok": true, "version": version(), "apiVersions": API_VERSIONS })).into_response()
}

fn machine_json(machine: &Machine) -> serde_json::Value {
    json!({ "publicKey": machine.public_key, "fingerprint": machine.fingerprint })
}

/// A client id: base64url of a SHA-256 digest.
fn is_client_id(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChallengeBody {
    client_id: String,
}

/// A JSON body, or why not (not JSON, the wrong fields): the handler answers that with its own 400 code.
type Body<T> = Result<Json<T>, JsonRejection>;

async fn challenge(State(state): State<Arc<ServerState>>, body: Body<ChallengeBody>) -> Response {
    let Some(Json(body)) = body.ok().filter(|b| is_client_id(&b.client_id)) else {
        return error(StatusCode::BAD_REQUEST, "invalid_challenge_request");
    };
    match state.authenticator.challenge(&body.client_id) {
        Ok(c) => Json(json!({ "nonce": c.nonce, "expiresAtMs": c.expires_at_ms, "machine": machine_json(&state.machine) })).into_response(),
        Err(code @ "too_many_challenges") => error(StatusCode::TOO_MANY_REQUESTS, code),
        Err(code) => error(StatusCode::FORBIDDEN, code),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionBody {
    client_id: String,
    nonce: String,
    signature: String,
    grant: String,
}

impl SessionBody {
    fn valid(&self) -> bool {
        is_client_id(&self.client_id)
            && (1..=128).contains(&self.nonce.len())
            && (1..=256).contains(&self.signature.len())
            && (1..=4096).contains(&self.grant.len())
    }
}

async fn open_session(State(state): State<Arc<ServerState>>, body: Body<SessionBody>) -> Response {
    let Some(Json(body)) = body.ok().filter(|b| b.valid()) else {
        return error(StatusCode::BAD_REQUEST, "invalid_session_request");
    };
    let opened = state.authenticator.open_session(SessionRequest {
        client_id: &body.client_id,
        nonce: &body.nonce,
        signature: &body.signature,
        grant: &body.grant,
    });
    match opened {
        Ok((token, expires_at_ms)) => Json(json!({ "token": token, "expiresAtMs": expires_at_ms })).into_response(),
        Err(SessionRefusal::Grant(refusal @ cotta_auth::GrantRefusal::MachineNotRegistered)) => {
            error(StatusCode::FORBIDDEN, refusal.code())
        }
        Err(SessionRefusal::Grant(refusal)) => error(StatusCode::UNAUTHORIZED, refusal.code()),
        Err(SessionRefusal::ClientAuthenticationFailed) => error(StatusCode::UNAUTHORIZED, "client_authentication_failed"),
    }
}

async fn current_session(State(state): State<Arc<ServerState>>, headers: HeaderMap) -> Response {
    match session_of(&state, &headers) {
        Ok(session) => Json(json!({
            "client": { "clientId": session.client_id },
            "accountId": session.account_id,
            "expiresAtMs": session.expires_at_ms,
            "machine": machine_json(&state.machine),
        }))
        .into_response(),
        Err(_) => error(StatusCode::UNAUTHORIZED, "session_expired"),
    }
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;
    use crate::auth::tests::Fixture;

    fn app(fixture: &Fixture) -> Router {
        let trust = fixture.trust();
        let state = ServerState {
            authenticator: Authenticator::new(Arc::new(move || Some(trust.clone())), "SHA256:machine".into(), Arc::new(|| 1_000)),
            machine: Machine {
                public_key: "machine-key".into(),
                fingerprint: "SHA256:machine".into(),
            },
        };
        router(Arc::new(state))
    }

    async fn call(
        app: &Router,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value) {
        let mut request = Request::builder().method(method).uri(path);
        if let Some(token) = token {
            request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let request = match body {
            Some(body) => request
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null))
    }

    #[tokio::test]
    async fn health_needs_no_session() {
        let app = app(&Fixture::new());
        let (status, body) = call(&app, "GET", "/api/v2/machine/health", None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["apiVersions"], json!([2]));
    }

    #[tokio::test]
    async fn an_app_of_the_account_signs_in() {
        let fixture = Fixture::new();
        let app = app(&fixture);
        let (status, body) = call(&app, "GET", "/api/v2/auth/session", None, None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::UNAUTHORIZED, Some("unauthorized"))
        );

        let (status, challenge) = call(
            &app,
            "POST",
            "/api/v2/auth/challenge",
            None,
            Some(json!({ "clientId": fixture.client_id })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(challenge["machine"]["fingerprint"], "SHA256:machine");
        let nonce = challenge["nonce"].as_str().unwrap();
        let session = json!({
            "clientId": fixture.client_id, "nonce": nonce,
            "signature": fixture.sign("SHA256:machine", nonce), "grant": fixture.grant(900, 100_000),
        });
        let (status, opened) = call(&app, "POST", "/api/v2/auth/session", None, Some(session)).await;
        assert_eq!(status, StatusCode::OK);
        let token = opened["token"].as_str().unwrap();

        let (status, current) = call(&app, "GET", "/api/v2/auth/session", Some(token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(current["client"]["clientId"], json!(fixture.client_id));
        let (status, body) = call(&app, "GET", "/api/v2/nothing", Some(token), None).await;
        assert_eq!((status, body["error"]["code"].as_str()), (StatusCode::NOT_FOUND, Some("not_found")));
    }

    #[tokio::test]
    async fn malformed_requests_are_refused() {
        let app = app(&Fixture::new());
        let (status, body) = call(&app, "POST", "/api/v2/auth/challenge", None, Some(json!({ "clientId": "x" }))).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_challenge_request"))
        );
        let (status, body) = call(&app, "POST", "/api/v2/auth/session", None, Some(json!({ "extra": 1 }))).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_session_request"))
        );
    }
}
