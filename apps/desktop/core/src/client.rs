//! A machine's Machine API v2 (docs/next-generation/daemon-api.md), signed in with this app's key and the account's
//! access grant for it.
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cotta_protocol as api;
use cotta_protocol::sessions::{
    List, PermissionDecision, ProjectSummary, QuestionAnswer, SessionState, SessionSummary, SubmitTurn, TurnAccepted, TurnOptions,
};
use cotta_protocol::timeline::{FullToolResult, TimelinePage};
use futures_util::{Stream, StreamExt};
use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::cloud::Cloud;
use crate::identity::{ClientIdentity, client_auth_message};
use crate::sse::{SseEvent, SseParser};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// A session is renewed this long before it expires.
const SESSION_MARGIN_MS: i64 = 5 * 60 * 1000;

#[derive(Clone, Debug, thiserror::Error)]
pub enum ClientError {
    /// The machine answered with a v2 error.
    #[error("{message}")]
    Api { status: u16, code: String, message: String },
    /// The machine admits no session for this app: `machine_not_registered` (it is on no account), `wrong_account`,
    /// `grant_revoked` or `access_revoked` (the app was revoked from the account), `client_authentication_failed`.
    #[error("{}", refusal_message(.0))]
    Refused(String),
    /// No access grant from the account (signed out, or the cloud can't be reached).
    #[error("{0}")]
    Grant(String),
    /// Something answered that is not the machine the account lists.
    #[error("the server is not the Cotta daemon of this machine")]
    WrongMachine,
    #[error("{0}")]
    Transport(String),
    #[error("unexpected answer: {0}")]
    Decode(String),
}

impl ClientError {
    pub fn code(&self) -> Option<&str> {
        match self {
            ClientError::Api { code, .. } => Some(code),
            _ => None,
        }
    }

    /// The machine could not be reached at all (as opposed to answering with an error).
    pub fn unreachable(&self) -> bool {
        matches!(self, ClientError::Transport(_))
    }

    /// A pinned connection met another certificate than the one the machine reported.
    pub fn certificate_mismatch(&self) -> bool {
        matches!(self, ClientError::Transport(message) if message.contains(crate::pin::MISMATCH))
    }
}

impl From<reqwest::Error> for ClientError {
    fn from(error: reqwest::Error) -> ClientError {
        if error.is_decode() {
            return ClientError::Decode(error.to_string());
        }
        // The innermost cause says what happened ("connection refused"), not reqwest's wrapper.
        let mut source: &dyn std::error::Error = &error;
        while let Some(next) = source.source() {
            source = next;
        }
        ClientError::Transport(if error.is_timeout() {
            "timed out".to_owned()
        } else {
            source.to_string()
        })
    }
}

/// What a refusal code means, for a message.
pub fn refusal_message(code: &str) -> String {
    match code {
        "machine_not_registered" => "the machine isn't registered to a Cotta account".to_owned(),
        "wrong_account" => "the machine is registered to another Cotta account".to_owned(),
        "grant_revoked" | "access_revoked" => "this app was revoked from your Cotta account".to_owned(),
        "grant_expired" => "this app's access grant expired (is this Mac's clock right?)".to_owned(),
        other => format!("the machine refused this app ({other})"),
    }
}

/// The machine as this app knows it (its key's fingerprint): answers from any other are refused.
#[derive(Clone, Debug)]
pub struct KnownMachine {
    pub fingerprint: String,
}

#[derive(Clone)]
struct Session {
    token: String,
    expires_at_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Challenge {
    nonce: String,
    machine: MachineKey,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MachineKey {
    fingerprint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionAnswer {
    token: String,
    expires_at_ms: i64,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

pub struct MachineClient {
    base: String,
    http: reqwest::Client,
    identity: Arc<ClientIdentity>,
    machine: KnownMachine,
    cloud: Arc<Cloud>,
    session: tokio::sync::Mutex<Option<Session>>,
}

impl MachineClient {
    /// `base`: the daemon's direct `https://` origin; `http` carries the connection's TLS pin; `cloud` grants this
    /// app access.
    pub fn new(
        base: impl Into<String>,
        http: reqwest::Client,
        identity: Arc<ClientIdentity>,
        machine: KnownMachine,
        cloud: Arc<Cloud>,
    ) -> MachineClient {
        MachineClient {
            base: base.into().trim_end_matches('/').to_owned(),
            http,
            identity,
            machine,
            cloud,
            session: tokio::sync::Mutex::new(None),
        }
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// The HTTP client the connection goes through (with its pin).
    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn machine(&self) -> &KnownMachine {
        &self.machine
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn error_from(response: reqwest::Response) -> ClientError {
        let status = response.status().as_u16();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        let code = body
            .pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or("http_error")
            .to_owned();
        let message = body
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("the machine answered {status}"));
        ClientError::Api { status, code, message }
    }

    async fn post_public<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T, ClientError> {
        let response = self.http.post(self.url(path)).json(&body).timeout(REQUEST_TIMEOUT).send().await?;
        if !response.status().is_success() {
            return Err(Self::error_from(response).await);
        }
        response.json().await.map_err(Into::into)
    }

    /// Opens a session with this app's key and the account's grant for it; `Refused` when the machine admits none.
    pub async fn sign_in(&self) -> Result<(), ClientError> {
        let mut fresh = false;
        loop {
            let challenge: Challenge = match self
                .post_public("/api/v2/auth/challenge", json!({ "clientId": self.identity.client_id }))
                .await
            {
                Err(ClientError::Api { status: 403, code, .. }) => return Err(ClientError::Refused(code)),
                other => other?,
            };
            if challenge.machine.fingerprint != self.machine.fingerprint {
                return Err(ClientError::WrongMachine);
            }
            let grant = self.cloud.grant(fresh).await.map_err(ClientError::Grant)?;
            let signature = self.identity.sign(&client_auth_message(
                &self.machine.fingerprint,
                &self.identity.client_id,
                &challenge.nonce,
            ));
            let answer: SessionAnswer = match self
                .post_public(
                    "/api/v2/auth/session",
                    json!({ "clientId": self.identity.client_id, "nonce": challenge.nonce, "signature": signature, "grant": grant }),
                )
                .await
            {
                // A grant the machine doesn't take (it expired early by the machine's clock, or the account's keys
                // changed): a new one, once.
                Err(ClientError::Api { code, .. }) if !fresh && (code == "grant_expired" || code == "grant_invalid") => {
                    fresh = true;
                    continue;
                }
                Err(ClientError::Api {
                    status: 401 | 403, code, ..
                }) => return Err(ClientError::Refused(code)),
                other => other?,
            };
            *self.session.lock().await = Some(Session {
                token: answer.token,
                expires_at_ms: answer.expires_at_ms,
            });
            return Ok(());
        }
    }

    async fn token(&self, stale: Option<&str>) -> Result<String, ClientError> {
        {
            let session = self.session.lock().await;
            if let Some(session) = session.as_ref()
                && Some(session.token.as_str()) != stale
                && session.expires_at_ms - now_ms() > SESSION_MARGIN_MS
            {
                return Ok(session.token.clone());
            }
        }
        self.sign_in().await?;
        Ok(self.session.lock().await.as_ref().map(|s| s.token.clone()).unwrap_or_default())
    }

    /// A signed-in request; a refused session (the daemon restarted, the token lapsed) signs in again once.
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Option<Duration>,
    ) -> Result<reqwest::Response, ClientError> {
        let mut stale: Option<String> = None;
        for _ in 0..2 {
            let token = self.token(stale.as_deref()).await?;
            let mut request = self.http.request(method.clone(), self.url(path)).bearer_auth(&token);
            if let Some(timeout) = timeout {
                request = request.timeout(timeout);
            }
            if let Some(body) = body {
                request = request.json(body);
            }
            let response = request.send().await?;
            if !response.status().is_success() {
                match Self::refused(Self::error_from(response).await) {
                    ClientError::Api { status: 401, .. } if stale.is_none() => {
                        stale = Some(token);
                        continue;
                    }
                    error => return Err(error),
                }
            }
            return Ok(response);
        }
        Err(ClientError::Refused("session_expired".to_owned()))
    }

    /// A request refused because the app lost access to the machine (`access_revoked`): not retried.
    fn refused(error: ClientError) -> ClientError {
        match error {
            ClientError::Api { status: 401, code, .. } if code == "access_revoked" => ClientError::Refused(code),
            other => other,
        }
    }

    pub async fn call<T: DeserializeOwned>(&self, method: Method, path: &str, body: Option<Value>) -> Result<T, ClientError> {
        let response = self.send(method, path, body.as_ref(), Some(REQUEST_TIMEOUT)).await?;
        response.json().await.map_err(Into::into)
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, ClientError> {
        self.call(Method::GET, path, None).await
    }

    pub async fn bytes(&self, path: &str) -> Result<Vec<u8>, ClientError> {
        let response = self.send(Method::GET, path, None, Some(REQUEST_TIMEOUT)).await?;
        Ok(response.bytes().await?.to_vec())
    }

    /// An event stream (`text/event-stream`), from after `last_event_id` when given.
    pub async fn events(
        &self,
        path: &str,
        last_event_id: Option<String>,
    ) -> Result<impl Stream<Item = Result<SseEvent, ClientError>> + use<>, ClientError> {
        let mut stale: Option<String> = None;
        loop {
            let token = self.token(stale.as_deref()).await?;
            let mut request = self
                .http
                .get(self.url(path))
                .bearer_auth(&token)
                .header("Accept", "text/event-stream");
            if let Some(id) = &last_event_id {
                request = request.header("Last-Event-ID", id);
            }
            let response = request.send().await?;
            if !response.status().is_success() {
                match Self::refused(Self::error_from(response).await) {
                    ClientError::Api { status: 401, .. } if stale.is_none() => {
                        stale = Some(token);
                        continue;
                    }
                    error => return Err(error),
                }
            }
            let mut parser = SseParser::default();
            return Ok(response.bytes_stream().flat_map(move |chunk| {
                let events: Vec<Result<SseEvent, ClientError>> = match chunk {
                    Ok(bytes) => parser.push(&bytes).into_iter().map(Ok).collect(),
                    Err(error) => vec![Err(error.into())],
                };
                futures_util::stream::iter(events)
            }));
        }
    }

    // ---- endpoints -------------------------------------------------------------------------------------------

    pub async fn info(&self) -> Result<api::MachineInfoV2, ClientError> {
        self.get("/api/v2/machine/info").await
    }

    /// Checks again whether Claude Code is installed on the machine (after installing it there).
    pub async fn recheck_claude(&self) -> Result<api::ClaudeCliStatusV2, ClientError> {
        self.call(Method::POST, "/api/v2/machine/cli/recheck", Some(serde_json::json!({})))
            .await
    }

    /// Asks the daemon to install the `version` release and restart on it (a 409 `update_in_progress`: one already
    /// runs). Running sessions outlive the restart.
    pub async fn start_update(&self, version: &str) -> Result<(), ClientError> {
        self.call::<Value>(Method::POST, "/api/v2/machine/update", Some(json!({ "version": version })))
            .await
            .map(drop)
    }

    pub async fn settings(&self) -> Result<api::SettingsV2, ClientError> {
        self.get("/api/v2/machine/settings").await
    }

    pub async fn models(&self, project_id: Option<&str>) -> Result<api::ModelCatalogV2, ClientError> {
        match project_id {
            Some(id) => self.get(&format!("/api/v2/machine/models?projectId={}", encode(id))).await,
            None => self.get("/api/v2/machine/models").await,
        }
    }

    pub async fn directories(&self, path: Option<&str>) -> Result<api::DirectoryListingV2, ClientError> {
        match path {
            Some(path) => self.get(&format!("/api/v2/machine/directories?path={}", encode(path))).await,
            None => self.get("/api/v2/machine/directories").await,
        }
    }

    pub async fn projects(&self, cursor: Option<&str>) -> Result<List<ProjectSummary>, ClientError> {
        let mut path = "/api/v2/projects?limit=100".to_owned();
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", encode(cursor)));
        }
        self.get(&path).await
    }

    pub async fn sessions(&self, project_id: &str, limit: u32, cursor: Option<&str>) -> Result<List<SessionSummary>, ClientError> {
        let mut path = format!("/api/v2/projects/{}/sessions?limit={limit}", encode(project_id));
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", encode(cursor)));
        }
        self.get(&path).await
    }

    /// The session's running state.
    pub async fn session(&self, session_id: &str) -> Result<SessionState, ClientError> {
        self.get(&format!("/api/v2/sessions/{}", encode(session_id))).await
    }

    /// Changes the session's options for the turns to come; its new state.
    pub async fn set_turn_options(&self, session_id: &str, options: &TurnOptions) -> Result<SessionState, ClientError> {
        let body = serde_json::to_value(options).map_err(|e| ClientError::Decode(e.to_string()))?;
        self.call(Method::PATCH, &format!("/api/v2/sessions/{}", encode(session_id)), Some(body))
            .await
    }

    /// A page of the session's turns, the newest, or those before the turn `before` (leniently decoded).
    pub async fn timeline(&self, session_id: &str, before: Option<&str>) -> Result<TimelinePage, ClientError> {
        let mut path = format!("/api/v2/sessions/{}/timeline?limit=30", encode(session_id));
        if let Some(before) = before {
            path.push_str(&format!("&before={}", encode(before)));
        }
        let raw: Value = self.get(&path).await?;
        crate::timeline::decode_page(raw).map_err(|e| ClientError::Decode(e.to_string()))
    }

    /// The whole text of a tool call's result, which the timeline cuts when it is long.
    pub async fn tool_result(&self, session_id: &str, turn_id: &str, tool_use_id: &str) -> Result<FullToolResult, ClientError> {
        self.get(&format!(
            "/api/v2/sessions/{}/turns/{}/blocks/{}/result",
            encode(session_id),
            encode(turn_id),
            encode(tool_use_id)
        ))
        .await
    }

    /// Starts a turn in a session; `new_in_project` starts a new session there instead (the machine names it).
    pub async fn send_turn(&self, session_id: &str, text: &str, new_in_project: Option<&str>) -> Result<TurnAccepted, ClientError> {
        let turn = SubmitTurn {
            turn_id: uuid::Uuid::new_v4().to_string(),
            text: text.to_owned(),
            turn_options: TurnOptions::default(),
        };
        let body = serde_json::to_value(&turn).map_err(|e| ClientError::Decode(e.to_string()))?;
        let path = match new_in_project {
            Some(project_id) => format!("/api/v2/projects/{}/sessions", encode(project_id)),
            None => format!("/api/v2/sessions/{}/turns", encode(session_id)),
        };
        self.call(Method::POST, &path, Some(body)).await
    }

    /// A POST the machine answers without a body.
    async fn act(&self, path: &str, body: Value) -> Result<(), ClientError> {
        self.send(Method::POST, path, Some(&body), Some(REQUEST_TIMEOUT)).await.map(drop)
    }

    pub async fn interrupt(&self, session_id: &str) -> Result<(), ClientError> {
        self.act(&format!("/api/v2/sessions/{}/interrupt", encode(session_id)), json!({}))
            .await
    }

    pub async fn answer_permission(&self, session_id: &str, request_id: &str, decision: &PermissionDecision) -> Result<(), ClientError> {
        let body = serde_json::to_value(decision).map_err(|e| ClientError::Decode(e.to_string()))?;
        self.act(
            &format!("/api/v2/sessions/{}/permissions/{}", encode(session_id), encode(request_id)),
            body,
        )
        .await
    }

    pub async fn answer_question(&self, session_id: &str, request_id: &str, answer: &QuestionAnswer) -> Result<(), ClientError> {
        let body = serde_json::to_value(answer).map_err(|e| ClientError::Decode(e.to_string()))?;
        self.act(
            &format!("/api/v2/sessions/{}/questions/{}", encode(session_id), encode(request_id)),
            body,
        )
        .await
    }
}

/// One path segment or query value, percent-encoded.
pub fn encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::Mutex;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::cloud::tests::Memory;

    pub(crate) type Handler = Arc<dyn Fn(&str, &str, Value) -> (u16, Value) + Send + Sync>;

    /// A stand-in server: each request (method and path, its headers, its JSON body) answered by `handler`.
    pub(crate) async fn serve(handler: Handler) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 4096];
                    let (head, body) = loop {
                        let n = stream.read(&mut buffer).await.unwrap();
                        request.extend_from_slice(&buffer[..n]);
                        let text = String::from_utf8_lossy(&request).into_owned();
                        if let Some((head, body)) = text.split_once("\r\n\r\n") {
                            let length = head
                                .lines()
                                .find_map(|l| {
                                    l.to_ascii_lowercase()
                                        .strip_prefix("content-length:")
                                        .map(|v| v.trim().parse().unwrap())
                                })
                                .unwrap_or(0usize);
                            if body.len() >= length || n == 0 {
                                break (head.to_owned(), body.to_owned());
                            }
                        }
                    };
                    // "GET /path HTTP/1.1" → "GET /path"
                    let line = head
                        .lines()
                        .next()
                        .and_then(|l| l.rsplit_once(' '))
                        .map(|(line, _)| line.to_owned())
                        .unwrap_or_default();
                    let (status, answer) = handler(&line, &head, serde_json::from_str(&body).unwrap_or(Value::Null));
                    let answer = answer.to_string();
                    let _ = stream
                        .write_all(
                            format!(
                                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                                answer.len()
                            )
                            .as_bytes(),
                        )
                        .await;
                });
            }
        });
        url
    }

    pub(crate) fn error(code: &str) -> Value {
        json!({ "error": { "code": code, "message": code } })
    }

    #[tokio::test]
    async fn signs_in_with_the_account_grant() {
        let identity = Arc::new(ClientIdentity::generate());
        let grants = Arc::new(Mutex::new(0));
        let cloud_url = {
            let (grants, public_key) = (grants.clone(), identity.public_key.clone());
            serve(Arc::new(move |line, head, body| {
                assert_eq!(line, "POST /v1/auth/apps/grant");
                assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                assert_eq!(body["clientPublicKey"], public_key.as_str());
                let mut n = grants.lock().unwrap();
                *n += 1;
                (200, json!({ "grant": format!("g{n}"), "expiresAtMs": now_ms() + 12 * 3600 * 1000 }))
            }))
            .await
        };
        let stored = json!({ "token": "tok", "githubLogin": "octo" }).to_string().into_bytes();
        let cloud = Cloud::new(
            cloud_url,
            Box::new(Memory(Mutex::new(Some(stored)))),
            "test".into(),
            identity.client_id.clone(),
            identity.public_key.clone(),
            Arc::new(|_| {}),
        );
        // The daemon: takes only the second grant (the first "expired" by its clock), then expires the first session
        // once, then the app is revoked.
        let sessions = Arc::new(Mutex::new(0));
        let daemon_url = {
            let (sessions, client_id) = (sessions.clone(), identity.client_id.clone());
            serve(Arc::new(move |line, head, body| match line {
                "POST /api/v2/auth/challenge" => {
                    assert_eq!(body["clientId"], client_id.as_str());
                    (
                        200,
                        json!({ "nonce": "n1", "expiresAtMs": 0, "machine": { "publicKey": "mk", "fingerprint": "SHA256:m" } }),
                    )
                }
                "POST /api/v2/auth/session" => {
                    assert_eq!(body["nonce"], "n1");
                    assert!(body["signature"].as_str().is_some_and(|s| !s.is_empty()));
                    if body["grant"] == "g1" {
                        return (401, error("grant_expired"));
                    }
                    assert_eq!(body["grant"], "g2");
                    let mut n = sessions.lock().unwrap();
                    *n += 1;
                    (200, json!({ "token": format!("token-{n}"), "expiresAtMs": now_ms() + 3600 * 1000 }))
                }
                "GET /api/v2/machine/settings" if head.contains("Bearer token-1") => (401, error("session_expired")),
                "GET /api/v2/machine/settings" => (200, json!({ "ok": true })),
                "GET /api/v2/machine/info" => (401, error("access_revoked")),
                other => panic!("unexpected {other}"),
            }))
            .await
        };
        let client = MachineClient::new(
            daemon_url,
            reqwest::Client::new(),
            identity,
            KnownMachine {
                fingerprint: "SHA256:m".into(),
            },
            cloud,
        );
        let settings: Value = client.get("/api/v2/machine/settings").await.unwrap();
        assert_eq!(settings, json!({ "ok": true }));
        assert_eq!(*sessions.lock().unwrap(), 2);
        assert_eq!(*grants.lock().unwrap(), 2);
        let revoked = client.get::<Value>("/api/v2/machine/info").await.unwrap_err();
        assert!(
            matches!(&revoked, ClientError::Refused(code) if code == "access_revoked"),
            "{revoked:?}"
        );
    }

    #[tokio::test]
    async fn refuses_another_machine() {
        let identity = Arc::new(ClientIdentity::generate());
        let daemon_url = serve(Arc::new(|_, _, _| {
            (
                200,
                json!({ "nonce": "n1", "expiresAtMs": 0, "machine": { "publicKey": "mk", "fingerprint": "SHA256:other" } }),
            )
        }))
        .await;
        let cloud = Cloud::new(
            "http://127.0.0.1:9".into(),
            Box::new(Memory(Mutex::new(None))),
            "test".into(),
            identity.client_id.clone(),
            identity.public_key.clone(),
            Arc::new(|_| {}),
        );
        let client = MachineClient::new(
            daemon_url,
            reqwest::Client::new(),
            identity,
            KnownMachine {
                fingerprint: "SHA256:m".into(),
            },
            cloud,
        );
        assert!(matches!(client.sign_in().await, Err(ClientError::WrongMachine)));
    }
}
