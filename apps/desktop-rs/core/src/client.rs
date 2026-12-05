//! A machine's Machine API v2 (docs/next-generation/daemon-api.md), signed in with this app's key.
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use cotta_api as api;
use futures_util::{Stream, StreamExt};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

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
    /// The machine doesn't trust this app's key (never paired, or revoked).
    #[error("this app is not trusted on the machine")]
    NotTrusted,
    /// Something answered that is not the machine this app knows.
    #[error("the server is not the Cotta daemon this app paired with")]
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

    /// A pinned connection met another certificate than the one paired with.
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

/// The machine as this app knows it: answers from any other are refused.
#[derive(Clone, Debug)]
pub struct KnownMachine {
    pub fingerprint: String,
    pub public_key: String,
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
    public_key: String,
    fingerprint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionAnswer {
    token: String,
    expires_at_ms: i64,
}

/// `POST /api/v2/auth/pairings`: the code to approve on the machine itself.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRequest {
    pub code: String,
    machine: MachineKey,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

pub struct MachineClient {
    base: String,
    http: reqwest::Client,
    identity: Arc<ClientIdentity>,
    machine: KnownMachine,
    session: tokio::sync::Mutex<Option<Session>>,
}

impl MachineClient {
    /// `base`: the daemon's origin (`http://127.0.0.1:3000`, a tunnel, or a direct `https://` address); `http`
    /// carries the connection's TLS pin, if any.
    pub fn new(base: impl Into<String>, http: reqwest::Client, identity: Arc<ClientIdentity>, machine: KnownMachine) -> MachineClient {
        MachineClient {
            base: base.into().trim_end_matches('/').to_owned(),
            http,
            identity,
            machine,
            session: tokio::sync::Mutex::new(None),
        }
    }

    pub fn base(&self) -> &str {
        &self.base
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

    /// Signs in with this app's key; `NotTrusted` when the machine doesn't know it.
    pub async fn sign_in(&self) -> Result<(), ClientError> {
        let challenge: Challenge = match self
            .post_public("/api/v2/auth/challenge", json!({ "clientId": self.identity.client_id }))
            .await
        {
            Err(ClientError::Api { status: 403, .. }) => return Err(ClientError::NotTrusted),
            other => other?,
        };
        if challenge.machine.public_key != self.machine.public_key || challenge.machine.fingerprint != self.machine.fingerprint {
            return Err(ClientError::WrongMachine);
        }
        let signature = self.identity.sign(&client_auth_message(
            &self.machine.fingerprint,
            &self.identity.client_id,
            &challenge.nonce,
        ));
        let answer: SessionAnswer = self
            .post_public(
                "/api/v2/auth/session",
                json!({ "clientId": self.identity.client_id, "nonce": challenge.nonce, "signature": signature }),
            )
            .await?;
        *self.session.lock().await = Some(Session {
            token: answer.token,
            expires_at_ms: answer.expires_at_ms,
        });
        Ok(())
    }

    /// Asks the machine to pair this app's key; the returned code is approved on the machine (`cotta clients approve`).
    pub async fn request_pairing(&self, name: &str) -> Result<PairingRequest, ClientError> {
        let request: PairingRequest = self
            .post_public(
                "/api/v2/auth/pairings",
                json!({ "publicKey": self.identity.public_key, "name": name }),
            )
            .await?;
        if request.machine.public_key != self.machine.public_key {
            return Err(ClientError::WrongMachine);
        }
        Ok(request)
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
            if response.status() == StatusCode::UNAUTHORIZED && stale.is_none() {
                stale = Some(token);
                continue;
            }
            if !response.status().is_success() {
                return Err(Self::error_from(response).await);
            }
            return Ok(response);
        }
        Err(ClientError::NotTrusted)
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
            if response.status() == StatusCode::UNAUTHORIZED && stale.is_none() {
                stale = Some(token);
                continue;
            }
            if !response.status().is_success() {
                return Err(Self::error_from(response).await);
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

    pub async fn projects(&self, cursor: Option<&str>) -> Result<api::ProjectListV2, ClientError> {
        let mut path = "/api/v2/projects?limit=100".to_owned();
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", encode(cursor)));
        }
        self.get(&path).await
    }

    pub async fn sessions(&self, project_id: &str, limit: u32, cursor: Option<&str>) -> Result<api::SessionListV2, ClientError> {
        let mut path = format!("/api/v2/projects/{}/sessions?limit={limit}", encode(project_id));
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", encode(cursor)));
        }
        self.get(&path).await
    }

    pub async fn session(&self, session_id: &str) -> Result<api::SessionDetailV2, ClientError> {
        self.get(&format!("/api/v2/sessions/{}", encode(session_id))).await
    }

    pub async fn patch_session(&self, session_id: &str, patch: Value) -> Result<api::SessionDetailV2, ClientError> {
        self.call(Method::PATCH, &format!("/api/v2/sessions/{}", encode(session_id)), Some(patch))
            .await
    }

    pub async fn timeline(&self, session_id: &str, before: Option<&str>) -> Result<api::SessionTimelineV2, ClientError> {
        let mut path = format!("/api/v2/sessions/{}/timeline?limit=30", encode(session_id));
        if let Some(before) = before {
            path.push_str(&format!("&before={}", encode(before)));
        }
        self.get(&path).await
    }

    /// The whole text of a tool call's result, which the timeline cuts when it is long.
    pub async fn tool_result(&self, session_id: &str, turn_id: &str, tool_use_id: &str) -> Result<api::ToolResultTextV2, ClientError> {
        self.get(&format!(
            "/api/v2/sessions/{}/turns/{}/blocks/{}/result",
            encode(session_id),
            encode(turn_id),
            encode(tool_use_id)
        ))
        .await
    }

    /// The subagents a turn started.
    pub async fn subagents(&self, session_id: &str, turn_id: &str) -> Result<api::SubagentListV2, ClientError> {
        self.get(&format!(
            "/api/v2/sessions/{}/turns/{}/subagents",
            encode(session_id),
            encode(turn_id)
        ))
        .await
    }

    /// A subagent's own turns.
    pub async fn subagent(&self, session_id: &str, turn_id: &str, agent_id: &str) -> Result<api::SubagentTimelineV2, ClientError> {
        self.get(&format!(
            "/api/v2/sessions/{}/turns/{}/subagents/{}",
            encode(session_id),
            encode(turn_id),
            encode(agent_id)
        ))
        .await
    }

    /// Starts a turn in a session; `new_in_project` starts a new session there instead.
    pub async fn send_turn(&self, session_id: &str, text: &str, new_in_project: Option<&str>) -> Result<api::TurnCreatedV2, ClientError> {
        let turn_id = uuid::Uuid::new_v4().to_string();
        match new_in_project {
            Some(project_id) => {
                let body = json!({ "sessionId": session_id, "text": text, "userMessageUuid": turn_id });
                self.call(
                    Method::POST,
                    &format!("/api/v2/projects/{}/sessions", encode(project_id)),
                    Some(body),
                )
                .await
            }
            None => {
                self.call(
                    Method::POST,
                    &format!("/api/v2/sessions/{}/turns", encode(session_id)),
                    Some(json!({ "text": text, "userMessageUuid": turn_id })),
                )
                .await
            }
        }
    }

    pub async fn interrupt(&self, session_id: &str) -> Result<Value, ClientError> {
        self.call(
            Method::POST,
            &format!("/api/v2/sessions/{}/interrupt", encode(session_id)),
            Some(json!({})),
        )
        .await
    }

    pub async fn answer_permission(&self, session_id: &str, request_id: &str, decision: Value) -> Result<Value, ClientError> {
        self.call(
            Method::POST,
            &format!("/api/v2/sessions/{}/permissions/{}", encode(session_id), encode(request_id)),
            Some(decision),
        )
        .await
    }

    pub async fn answer_question(&self, session_id: &str, request_id: &str, answer: Value) -> Result<Value, ClientError> {
        self.call(
            Method::POST,
            &format!("/api/v2/sessions/{}/questions/{}", encode(session_id), encode(request_id)),
            Some(answer),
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
