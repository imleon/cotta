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
    pub history: Arc<crate::history::sessions::History>,
    pub runtime: Arc<crate::runtime::session::Manager>,
    pub settings: Arc<crate::settings::Settings>,
    pub terminals: Arc<crate::runtime::terminal::Terminals>,
    pub updater: Arc<crate::update::Updater>,
    /// Claude Code's status, once found (`machine/info`, rechecked on request).
    pub claude_cli: tokio::sync::Mutex<Option<serde_json::Value>>,
    pub started: std::time::Instant,
    /// Names this run of the daemon in the machine's event stream.
    pub epoch: String,
}

impl ServerState {
    pub fn new(
        authenticator: Authenticator,
        machine: Machine,
        history: Arc<crate::history::sessions::History>,
        runtime: Arc<crate::runtime::session::Manager>,
        settings: Arc<crate::settings::Settings>,
        terminals: Arc<crate::runtime::terminal::Terminals>,
        updater: Arc<crate::update::Updater>,
    ) -> ServerState {
        ServerState {
            authenticator,
            machine,
            history,
            runtime,
            settings,
            terminals,
            updater,
            claude_cli: tokio::sync::Mutex::new(None),
            started: std::time::Instant::now(),
            epoch: uuid::Uuid::new_v4().to_string(),
        }
    }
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
        .merge(crate::session_routes::routes())
        .merge(crate::runtime_routes::routes())
        .merge(crate::machine_routes::routes())
        .merge(crate::terminal_routes::routes())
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
        app_reading(fixture, std::env::temp_dir().join("cotta-server-no-projects"))
    }

    /// An app whose daemon reads transcripts from `projects`.
    fn app_reading(fixture: &Fixture, projects: std::path::PathBuf) -> Router {
        let trust = fixture.trust();
        let home = crate::home::Home {
            root: std::env::temp_dir().join(format!("cotta-server-{}", rand::random::<u64>())),
        };
        let history = Arc::new(crate::history::sessions::History::open(&home, projects.clone()).unwrap());
        // Short: the shims' socket paths must fit.
        let sockets = std::path::PathBuf::from(format!("/tmp/cv-{:08x}", rand::random::<u32>()));
        let mut config = crate::runtime::session::tests::config(&sockets, &projects, crate::runtime::session::IDLE_CLOSE);
        let settings = Arc::new(crate::settings::Settings::open(home.root.join("settings.json")));
        config.settings = Some(settings.clone());
        let terminals = Arc::new(crate::runtime::terminal::Terminals::new(
            config.shim.clone(),
            config.socket_dir.clone(),
            config.env.clone(),
            "/bin/sh".into(),
        ));
        let state = ServerState::new(
            Authenticator::new(Arc::new(move || Some(trust.clone())), "SHA256:machine".into(), Arc::new(|| 1_000)),
            Machine {
                public_key: "machine-key".into(),
                fingerprint: "SHA256:machine".into(),
            },
            history.clone(),
            crate::runtime::session::Manager::new(config, history.live.clone()),
            settings,
            terminals,
            Arc::new(crate::update::Updater::new(&home.root)),
        );
        router(Arc::new(state))
    }

    /// Signs in as the fixture's app; its session token.
    async fn sign_in(app: &Router, fixture: &Fixture) -> String {
        let (_, challenge) = call(
            app,
            "POST",
            "/api/v2/auth/challenge",
            None,
            Some(json!({ "clientId": fixture.client_id })),
        )
        .await;
        let nonce = challenge["nonce"].as_str().unwrap();
        let session = json!({
            "clientId": fixture.client_id, "nonce": nonce,
            "signature": fixture.sign("SHA256:machine", nonce), "grant": fixture.grant(900, 100_000),
        });
        let (_, opened) = call(app, "POST", "/api/v2/auth/session", None, Some(session)).await;
        opened["token"].as_str().unwrap().to_owned()
    }

    /// Reads server-sent events from a response until `done` says so (or a few seconds pass): their ids and data.
    async fn read_events(mut body: Body, done: impl Fn(&[(String, serde_json::Value)]) -> bool) -> Vec<(String, serde_json::Value)> {
        read_events_from(&mut body, done).await
    }

    /// As [`read_events`], leaving the rest of the stream to read later (an event cut in two by `done` is lost).
    async fn read_events_from(body: &mut Body, done: impl Fn(&[(String, serde_json::Value)]) -> bool) -> Vec<(String, serde_json::Value)> {
        let mut text = String::new();
        let mut events = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while !done(&events) && tokio::time::Instant::now() < deadline {
            let Ok(Some(Ok(frame))) = tokio::time::timeout(std::time::Duration::from_millis(500), body.frame()).await else {
                continue;
            };
            if let Ok(data) = frame.into_data() {
                text.push_str(&String::from_utf8_lossy(&data));
            }
            while let Some(end) = text.find("\n\n") {
                let chunk: String = text.drain(..end + 2).collect();
                let id = chunk.lines().find_map(|l| l.strip_prefix("id: ")).unwrap_or_default().to_owned();
                if let Some(data) = chunk.lines().find_map(|l| l.strip_prefix("data: ")) {
                    events.push((id, serde_json::from_str(data).unwrap()));
                }
            }
        }
        events
    }

    #[tokio::test]
    async fn streams_what_is_appended_and_resumes_from_the_last_event() {
        use std::io::Write;
        let fixture = Fixture::new();
        let projects = std::env::temp_dir().join(format!("cotta-projects-{}", rand::random::<u64>()));
        std::fs::create_dir_all(projects.join("-w")).unwrap();
        let path = projects.join("-w/s1.jsonl");
        std::fs::write(
            &path,
            format!("{}\n", json!({ "type": "user", "uuid": "p1", "message": { "content": "one" } })),
        )
        .unwrap();
        let app = app_reading(&fixture, projects.clone());
        let token = sign_in(&app, &fixture).await;
        let (_, page) = call(&app, "GET", "/api/v2/sessions/s1/timeline", Some(&token), None).await;
        let seq = page["seq"].as_str().unwrap().to_owned();

        let request = |last: &str| {
            Request::builder()
                .uri("/api/v2/sessions/s1/events")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header("last-event-id", last)
                .body(Body::empty())
                .unwrap()
        };
        let response = app.clone().oneshot(request(&seq)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let answer = json!({ "type": "assistant", "uuid": "a1", "parentUuid": "p1",
                             "message": { "id": "m1", "content": [{ "type": "text", "text": "hi" }] } });
        writeln!(std::fs::OpenOptions::new().append(true).open(&path).unwrap(), "{answer}").unwrap();
        let events = read_events(response.into_body(), |e| !e.is_empty()).await;
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].1["type"], "block");
        assert_eq!(events[0].1["block"]["text"], "hi");

        // A second answer while the client is away: on reconnecting it gets just that one.
        let later = json!({ "type": "assistant", "uuid": "a2", "parentUuid": "a1",
                            "message": { "id": "m2", "content": [{ "type": "text", "text": "again" }] } });
        writeln!(std::fs::OpenOptions::new().append(true).open(&path).unwrap(), "{later}").unwrap();
        tokio::time::sleep(crate::history::live::POLL_INTERVAL * 3).await;
        let response = app.clone().oneshot(request(&events[0].0)).await.unwrap();
        let replayed = read_events(response.into_body(), |e| !e.is_empty()).await;
        assert_eq!(replayed[0].1["block"]["text"], "again");
        // A seq from elsewhere: read the timeline again.
        let response = app.clone().oneshot(request("1-1")).await.unwrap();
        let reset = read_events(response.into_body(), |e| !e.is_empty()).await;
        assert_eq!(reset[0].1["type"], "reset");
        let _ = std::fs::remove_dir_all(projects);
    }

    #[tokio::test]
    async fn the_machine_stream_says_which_sessions_changed() {
        let fixture = Fixture::new();
        let projects = std::env::temp_dir().join(format!("cotta-projects-{}", rand::random::<u64>()));
        std::fs::create_dir_all(projects.join("-w")).unwrap();
        let app = app_reading(&fixture, projects.clone());
        let token = sign_in(&app, &fixture).await;
        let request = Request::builder()
            .uri("/api/v2/events")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let mut body = response.into_body();
        let connected = read_events_from(&mut body, |e| !e.is_empty()).await;
        assert_eq!(connected[0].1["type"], "connected");
        // The watch sets up asynchronously on macOS.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        let path = projects.join("-w/s1.jsonl");
        let line = json!({ "type": "user", "uuid": "p1", "cwd": "/nowhere/w", "message": { "content": "one" } });
        std::fs::write(&path, format!("{line}\n")).unwrap();
        let project_id = crate::history::projects::project_id(std::path::Path::new("/nowhere/w"));
        let changed = read_events_from(&mut body, |e| e.iter().any(|(_, e)| e["type"] == "session_changed")).await;
        assert!(
            changed
                .iter()
                .any(|(_, e)| *e == json!({ "type": "project_changed", "projectId": project_id })),
            "{changed:?}"
        );
        assert!(
            changed
                .iter()
                .any(|(_, e)| *e == json!({ "type": "session_changed", "projectId": project_id, "sessionId": "s1" })),
            "{changed:?}"
        );
        for (_, event) in &changed {
            serde_json::from_value::<cotta_protocol::MachineEventV2>(event.clone()).expect("MachineEventV2");
        }

        std::fs::remove_file(&path).unwrap();
        let removed = read_events_from(&mut body, |e| e.iter().any(|(_, e)| e["type"] == "session_removed")).await;
        assert!(
            removed
                .iter()
                .any(|(_, e)| e["type"] == "session_removed" && e["sessionId"] == "s1"),
            "{removed:?}"
        );
        let _ = std::fs::remove_dir_all(projects);
    }

    #[tokio::test]
    async fn lists_projects_and_their_sessions() {
        let fixture = Fixture::new();
        let projects = std::env::temp_dir().join(format!("cotta-projects-{}", rand::random::<u64>()));
        std::fs::create_dir_all(projects.join("-w")).unwrap();
        let session = |id: &str, cwd: &str, at: &str, prompt: &str| {
            let line = json!({ "type": "user", "uuid": format!("{id}-p"), "cwd": cwd, "timestamp": at, "entrypoint": "cli",
                               "message": { "content": prompt } });
            std::fs::write(projects.join(format!("-w/{id}.jsonl")), format!("{line}\n")).unwrap();
        };
        session("s1", "/nowhere/a", "2026-01-01T00:00:00.000Z", "first in a");
        session("s2", "/nowhere/a", "2026-01-03T00:00:00.000Z", "second in a");
        session("s3", "/nowhere/b", "2026-01-02T00:00:00.000Z", "only in b");
        std::fs::write(projects.join("-w/empty.jsonl"), "{\"type\":\"summary\"}\n").unwrap();
        let app = app_reading(&fixture, projects.clone());
        let token = sign_in(&app, &fixture).await;

        let (status, list) = call(&app, "GET", "/api/v2/projects", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        let ids: Vec<_> = list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["projectId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["-nowhere-a", "-nowhere-b"]);
        assert_eq!(list["items"][0]["sessionCount"], 2);
        assert_eq!(list["items"][0]["name"], "a");

        let (_, first) = call(&app, "GET", "/api/v2/projects/-nowhere-a/sessions?limit=1", Some(&token), None).await;
        assert_eq!(first["items"][0]["sessionId"], "s2");
        assert_eq!(first["items"][0]["title"], "second in a");
        assert_eq!(first["items"][0]["entrypoint"], "cli");
        assert_eq!(first["items"][0]["activity"], "idle");
        assert_eq!(first["items"][0]["turnCount"], 1);
        let cursor = first["nextCursor"].as_str().unwrap();
        let (_, second) = call(
            &app,
            "GET",
            &format!("/api/v2/projects/-nowhere-a/sessions?limit=1&cursor={cursor}"),
            Some(&token),
            None,
        )
        .await;
        assert_eq!(second["items"][0]["sessionId"], "s1");
        assert_eq!(second.get("nextCursor"), None);

        let (status, body) = call(&app, "GET", "/api/v2/projects/-nowhere-c/sessions", Some(&token), None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("project_not_found"))
        );
        let (status, body) = call(&app, "GET", "/api/v2/projects?cursor=x", Some(&token), None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_cursor"))
        );
        let _ = std::fs::remove_dir_all(projects);
    }

    #[tokio::test]
    async fn serves_a_sessions_timeline_a_page_at_a_time() {
        let fixture = Fixture::new();
        let projects = std::env::temp_dir().join(format!("cotta-projects-{}", rand::random::<u64>()));
        std::fs::create_dir_all(projects.join("-w")).unwrap();
        let lines: String = (1..=3)
            .map(|i| {
                let parent = (i > 1).then(|| format!("p{}", i - 1));
                let line = json!({ "type": "user", "uuid": format!("p{i}"), "parentUuid": parent,
                                   "message": { "content": format!("prompt {i}") } });
                format!("{line}\n")
            })
            .collect();
        std::fs::write(projects.join("-w/s1.jsonl"), lines).unwrap();
        let app = app_reading(&fixture, projects.clone());
        let (status, _) = call(&app, "GET", "/api/v2/sessions/s1/timeline", None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let token = sign_in(&app, &fixture).await;
        let (status, page) = call(&app, "GET", "/api/v2/sessions/s1/timeline?limit=2", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(page["turns"].as_array().unwrap().len(), 2);
        assert_eq!(page["turns"][1]["turnId"], "p3");
        assert_eq!(page["before"], "p2");
        assert!(page["seq"].as_str().unwrap().starts_with('o'));
        let (_, older) = call(&app, "GET", "/api/v2/sessions/s1/timeline?before=p2", Some(&token), None).await;
        assert_eq!(older["turns"][0]["turnId"], "p1");
        assert_eq!(older.get("before"), None);
        let (status, body) = call(&app, "GET", "/api/v2/sessions/s1/timeline?before=x", Some(&token), None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("turn_not_found"))
        );
        let (status, body) = call(&app, "GET", "/api/v2/sessions/nope/timeline", Some(&token), None).await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("session_not_found"))
        );
        let _ = std::fs::remove_dir_all(projects);
    }

    #[tokio::test]
    async fn a_terminal_over_its_websocket() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

        let fixture = Fixture::new();
        let app = app(&fixture);
        let token = sign_in(&app, &fixture).await;
        let (status, info) = call(&app, "POST", "/api/v2/terminals", Some(&token), Some(json!({ "cwd": "/tmp" }))).await;
        assert_eq!(status, StatusCode::CREATED, "{info}");
        let id = info["terminalId"].as_str().unwrap().to_owned();
        let (status, _) = call(&app, "POST", "/api/v2/terminals", Some(&token), Some(json!({ "cwd": "nowhere" }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        // From a web page: refused.
        let page = Request::builder()
            .uri("/api/v2/terminals")
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header(header::ORIGIN, "https://example.com")
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(page).await.unwrap().status(), StatusCode::FORBIDDEN);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app.clone()).into_future());
        let mut request = format!("ws://{address}/api/v2/terminals/{id}/ws").into_client_request().unwrap();
        request
            .headers_mut()
            .insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let (_, list) = call(&app, "GET", "/api/v2/terminals", Some(&token), None).await;
        assert_eq!(list["items"][0]["attached"], true);
        socket
            .send(Message::text(json!({ "type": "resize", "cols": 120, "rows": 40 }).to_string()))
            .await
            .unwrap();
        socket
            .send(Message::text(
                json!({ "type": "input", "data": "echo $((6 * 7))-ok; exit 3\n" }).to_string(),
            ))
            .await
            .unwrap();
        let mut output = String::new();
        let mut notice = None;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(Ok(message)) = socket.next().await {
                match message {
                    Message::Binary(bytes) => output.push_str(&String::from_utf8_lossy(&bytes)),
                    Message::Text(text) => notice = Some(serde_json::from_str::<serde_json::Value>(&text).unwrap()),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        })
        .await;
        assert!(output.contains("42-ok"), "{output:?}");
        assert_eq!(notice, Some(json!({ "type": "exit", "exitCode": 3, "signal": null })));
        // The shell has exited: the terminal is gone.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let (_, list) = call(&app, "GET", "/api/v2/terminals", Some(&token), None).await;
        assert_eq!(list["items"], json!([]));
        let (status, _) = call(&app, "DELETE", &format!("/api/v2/terminals/{id}"), Some(&token), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn the_machine_endpoints_answer_in_the_contracts_shapes() {
        let fixture = Fixture::new();
        let root = std::env::temp_dir().join(format!("cotta-machine-{}", rand::random::<u64>()));
        let projects = root.join("claude/projects");
        std::fs::create_dir_all(&projects).unwrap();
        let app = app_reading(&fixture, projects.clone());
        let token = sign_in(&app, &fixture).await;

        let (status, info) = call(&app, "GET", "/api/v2/machine/info", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        serde_json::from_value::<cotta_protocol::MachineInfoV2>(info).expect("MachineInfoV2");

        let (_, settings) = call(&app, "GET", "/api/v2/machine/settings", Some(&token), None).await;
        serde_json::from_value::<cotta_protocol::SettingsV2>(settings).expect("SettingsV2");
        let patch = json!({ "defaultPermissionMode": "acceptEdits" });
        let (status, settings) = call(&app, "PATCH", "/api/v2/machine/settings", Some(&token), Some(patch)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(settings["defaultPermissionMode"], "acceptEdits");
        let (status, _) = call(&app, "PATCH", "/api/v2/machine/settings", Some(&token), Some(json!({ "x": 1 }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // None reported yet: asked of Claude Code, then kept.
        let (status, models) = call(&app, "GET", "/api/v2/machine/models", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK, "{models}");
        assert_eq!(models["models"][0]["value"], "fake");
        serde_json::from_value::<cotta_protocol::ModelCatalogV2>(models).expect("ModelCatalogV2");
        let (_, settings) = call(&app, "GET", "/api/v2/machine/settings", Some(&token), None).await;
        assert_eq!(settings["modelCatalog"]["models"][0]["value"], "fake");

        let path = format!("/api/v2/machine/directories?path={}", root.display());
        let (status, listing) = call(&app, "GET", &path, Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(listing["directories"][0]["name"], "claude");
        let (status, _) = call(&app, "GET", "/api/v2/machine/directories?path=nope", Some(&token), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // A test build is no install: it does not update itself.
        let (_, update) = call(&app, "GET", "/api/v2/machine/update", Some(&token), None).await;
        assert_eq!(update, json!({ "inProgress": false, "log": null }));
        let bad = json!({ "version": "1.0.0; reboot" });
        let (status, _) = call(&app, "POST", "/api/v2/machine/update", Some(&token), Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let good = json!({ "version": "1.0.0" });
        let (status, refused) = call(&app, "POST", "/api/v2/machine/update", Some(&token), Some(good)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(refused["error"]["code"], "not_an_installed_build");
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn runs_a_session_over_the_api() {
        let fixture = Fixture::new();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("cotta-run-{}", rand::random::<u64>()));
        let (projects, work) = (root.join("claude/projects"), root.join("work"));
        std::fs::create_dir_all(projects.join("-seed")).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let seed = json!({ "type": "user", "uuid": "p1", "cwd": work, "message": { "content": "earlier" } });
        std::fs::write(projects.join("-seed/s0.jsonl"), format!("{seed}\n")).unwrap();
        let app = app_reading(&fixture, projects.clone());
        let token = sign_in(&app, &fixture).await;
        let project_id = crate::history::projects::project_id(&work);
        let turn_id = uuid::Uuid::new_v4().to_string();
        let turn = json!({ "turnId": turn_id, "text": "please approve" });

        let (status, accepted) = call(
            &app,
            "POST",
            &format!("/api/v2/projects/{project_id}/sessions"),
            Some(&token),
            Some(turn.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(accepted["turnId"], turn_id.as_str());
        let session_id = accepted["sessionId"].as_str().unwrap().to_owned();
        let session = format!("/api/v2/sessions/{session_id}");
        let state = loop {
            let (status, state) = call(&app, "GET", &session, Some(&token), None).await;
            assert_eq!(status, StatusCode::OK);
            if state["phase"] == "waiting" {
                break state;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        assert_eq!(state["owner"], "cotta");
        assert_eq!(state["activeTurnId"], turn_id.as_str());
        let request_id = state["pendingApprovals"][0]["requestId"].as_str().unwrap();
        // The session is listed as waiting.
        let (_, sessions) = call(&app, "GET", &format!("/api/v2/projects/{project_id}/sessions"), Some(&token), None).await;
        let listed = sessions["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["sessionId"] == session_id.as_str())
            .cloned();
        assert_eq!(listed.unwrap()["activity"], "waiting");
        let (status, body) = call(
            &app,
            "POST",
            &format!("{session}/turns"),
            Some(&token),
            Some(json!({ "turnId": uuid::Uuid::new_v4(), "text": "x" })),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::CONFLICT, Some("session_busy"))
        );

        let (status, _) = call(
            &app,
            "POST",
            &format!("{session}/permissions/{request_id}"),
            Some(&token),
            Some(json!({ "decision": "allow" })),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, body) = call(
            &app,
            "POST",
            &format!("{session}/permissions/{request_id}"),
            Some(&token),
            Some(json!({ "decision": "allow" })),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("request_not_found"))
        );
        loop {
            let (_, state) = call(&app, "GET", &session, Some(&token), None).await;
            if state["phase"] == "idle" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let (_, page) = call(&app, "GET", &format!("{session}/timeline"), Some(&token), None).await;
        assert_eq!(page["turns"][0]["turnId"], turn_id.as_str());
        assert!(
            page["turns"][0]["blocks"]
                .as_array()
                .unwrap()
                .iter()
                .any(|b| b["kind"] == "tool_call")
        );

        // A retry is answered as before; the session's options change for the turns to come.
        let (status, retried) = call(&app, "POST", &format!("{session}/turns"), Some(&token), Some(turn)).await;
        assert_eq!((status, retried["replayed"].as_bool()), (StatusCode::OK, Some(true)));
        let (_, state) = call(&app, "PATCH", &session, Some(&token), Some(json!({ "model": "opus" }))).await;
        assert_eq!(state["turnOptions"]["model"], "opus");
        let (status, body) = call(
            &app,
            "POST",
            &format!("{session}/turns"),
            Some(&token),
            Some(json!({ "turnId": "not-a-uuid", "text": "x" })),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::BAD_REQUEST, Some("invalid_turn_id"))
        );
        let (status, body) = call(
            &app,
            "POST",
            "/api/v2/sessions/nope/turns",
            Some(&token),
            Some(json!({ "turnId": turn_id, "text": "x" })),
        )
        .await;
        assert_eq!(
            (status, body["error"]["code"].as_str()),
            (StatusCode::NOT_FOUND, Some("session_not_found"))
        );
        let (status, _) = call(&app, "POST", &format!("{session}/interrupt"), Some(&token), None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let _ = std::fs::remove_dir_all(root);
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
