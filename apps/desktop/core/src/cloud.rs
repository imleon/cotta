//! This app's sign-in to the user's Cotta account, the root of its access to machines: the account lists its machines
//! (and where each accepts direct connections), and signs the short-lived access grants a machine of the account admits
//! this app's key with (docs/next-generation/machine-lifecycle.md). Sign-in goes through the system browser and back to
//! a one-off loopback port (PKCE).
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, watch};

use crate::identity::SecretStore;

/// The deployed Cotta cloud; `COTTA_CLOUD_URL` points a development build elsewhere.
pub const DEFAULT_CLOUD_URL: &str = "https://cotta-cloud.lostleon.workers.dev";
const CALLBACK_PATH: &str = "/callback";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// A grant is renewed once less than this is left of it (they last 12 hours).
const GRANT_MARGIN_MS: i64 = 60 * 60 * 1000;

pub fn cloud_url() -> String {
    crate::paths::development()
        .then(|| std::env::var("COTTA_CLOUD_URL").ok())
        .flatten()
        .unwrap_or_else(|| DEFAULT_CLOUD_URL.to_owned())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CloudState {
    SignedOut { error: Option<String> },
    SigningIn,
    SignedIn { github_login: String },
}

/// An address a machine accepts direct connections at, from its latest heartbeat.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAddress {
    pub url: String,
    pub certificate_fingerprint: String,
    /// The network interface it is on, when the machine says.
    #[serde(default)]
    pub interface: Option<String>,
    /// The account asked the machine to stop listening there: not used.
    #[serde(default)]
    pub removing: bool,
}

/// One of the account's machines this app reaches (directly, This Mac too), as reported to the account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub machine_id: String,
    pub connected: bool,
}

/// A machine on the account (`cloudMachineSchema`; only what this app reads).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMachine {
    pub machine_id: String,
    pub name: String,
    /// The OS user its daemon runs as: each user of a host runs a daemon of their own, a machine of its own.
    #[serde(default)]
    pub user: Option<String>,
    pub fingerprint: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub addresses: Vec<CloudAddress>,
    #[serde(default)]
    pub version: Option<String>,
    /// When the account last heard from it.
    #[serde(default)]
    pub last_seen_at_ms: Option<i64>,
}

impl CloudMachine {
    /// How it is shown: `imleon@Mac.lan`, or the name alone when its daemon doesn't say its user.
    pub fn title(&self) -> String {
        match &self.user {
            Some(user) => format!("{user}@{}", self.name),
            None => self.name.clone(),
        }
    }

    /// The addresses an app may connect at (not those being removed).
    pub fn usable_addresses(&self) -> impl Iterator<Item = &CloudAddress> {
        self.addresses.iter().filter(|a| !a.removing)
    }
}

/// `host:port` of an `https://` address, as shown.
pub fn host_port(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|u| Some(format!("{}:{}", u.host_str()?, u.port_or_known_default()?)))
        .unwrap_or_else(|| url.to_owned())
}

/// An access grant and when it expires.
#[derive(Clone)]
struct Grant {
    grant: String,
    expires_at_ms: i64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    token: String,
    github_login: String,
}

pub struct Cloud {
    url: String,
    store: Box<dyn SecretStore>,
    http: reqwest::Client,
    stored: Mutex<Option<Stored>>,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
    pub state: watch::Sender<CloudState>,
    /// Shown on the web, where the user can revoke this app.
    client_name: String,
    /// The key this app signs in to machines with: the account grants access to it, so revoking the app on the web
    /// revokes it on every machine too.
    client_id: String,
    client_public_key: String,
    grant: Mutex<Option<Grant>>,
    open_url: Arc<dyn Fn(String) + Send + Sync>,
}

impl Cloud {
    pub fn new(
        url: String,
        store: Box<dyn SecretStore>,
        client_name: String,
        client_id: String,
        client_public_key: String,
        open_url: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Arc<Cloud> {
        let stored: Option<Stored> = store.load().ok().flatten().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let state = match &stored {
            Some(s) => CloudState::SignedIn {
                github_login: s.github_login.clone(),
            },
            None => CloudState::SignedOut { error: None },
        };
        Arc::new(Cloud {
            url: url.trim_end_matches('/').to_owned(),
            store,
            http: reqwest::Client::builder().build().expect("http client"),
            stored: Mutex::new(stored),
            cancel: Mutex::new(None),
            state: watch::channel(state).0,
            client_name,
            client_id,
            client_public_key,
            grant: Mutex::new(None),
            open_url,
        })
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn signed_in(&self) -> bool {
        self.stored.lock().unwrap().is_some()
    }

    fn keep(&self, stored: Option<Stored>) {
        let result = match &stored {
            Some(s) => self.store.save(&serde_json::to_vec(s).unwrap_or_default()),
            None => self.store.delete(),
        };
        if let Err(error) = result {
            eprintln!("Cotta could not keep its sign-in: {error}");
        }
        *self.stored.lock().unwrap() = stored;
        *self.grant.lock().unwrap() = None;
    }

    /// Signs this app out here: the cloud no longer takes its token.
    fn lost_sign_in(&self, message: &str) {
        self.keep(None);
        self.state.send_replace(CloudState::SignedOut {
            error: Some(message.to_owned()),
        });
    }

    /// Opens the browser to sign in and waits for it to come back: signed in, failed or cancelled.
    pub async fn sign_in(&self) {
        if self.cancel.lock().unwrap().is_some() || self.signed_in() {
            return;
        }
        let (cancel, cancelled) = oneshot::channel();
        *self.cancel.lock().unwrap() = Some(cancel);
        self.state.send_replace(CloudState::SigningIn);
        let error = self.sign_in_flow(cancelled).await.err();
        *self.cancel.lock().unwrap() = None;
        self.state.send_replace(match (error, self.stored.lock().unwrap().as_ref()) {
            (None, Some(s)) => CloudState::SignedIn {
                github_login: s.github_login.clone(),
            },
            (error, _) => CloudState::SignedOut { error: error.flatten() },
        });
    }

    /// Err(None): cancelled; Err(Some): what went wrong.
    async fn sign_in_flow(&self, cancelled: oneshot::Receiver<()>) -> Result<(), Option<String>> {
        let verifier = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
        let state = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| Some(format!("Could not wait for the browser: {e}")))?;
        let port = listener.local_addr().map_err(|e| Some(e.to_string()))?.port();
        let redirect = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
        let mut login = url::Url::parse(&format!("{}/v1/auth/github/login", self.url)).map_err(|e| Some(e.to_string()))?;
        login
            .query_pairs_mut()
            .append_pair("client", "app")
            .append_pair("redirect", &redirect)
            .append_pair("state", &state)
            .append_pair("challenge", &challenge);
        (self.open_url)(login.to_string());
        let outcome = tokio::select! {
            outcome = callback(&listener, &state) => outcome,
            _ = cancelled => return Err(None),
            _ = tokio::time::sleep(LOGIN_TIMEOUT) => Err("timed_out".to_owned()),
        };
        let code = outcome.map_err(|error| {
            Some(if error == "denied" {
                "Sign-in was cancelled in the browser.".to_owned()
            } else {
                format!("Sign-in didn't finish ({error}).")
            })
        })?;
        let response = self
            .http
            .post(format!("{}/v1/auth/app/exchange", self.url))
            .json(&json!({ "code": code, "codeVerifier": verifier, "name": self.client_name, "clientId": self.client_id }))
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| Some(format!("Could not reach the Cotta cloud: {e}")))?;
        let status = response.status();
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Exchange {
            token: String,
            account: Account,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Account {
            github_login: String,
        }
        let exchange = match response.json::<Exchange>().await {
            Ok(exchange) if status.is_success() => exchange,
            _ => return Err(Some(format!("The Cotta cloud refused the sign-in ({}).", status.as_u16()))),
        };
        self.keep(Some(Stored {
            token: exchange.token,
            github_login: exchange.account.github_login,
        }));
        Ok(())
    }

    pub fn cancel_sign_in(&self) {
        if let Some(cancel) = self.cancel.lock().unwrap().take() {
            let _ = cancel.send(());
        }
    }

    /// Signs this app out here and in the cloud, which forgets its token.
    pub async fn sign_out(&self) {
        let stored = self.stored.lock().unwrap().clone();
        self.keep(None);
        self.state.send_replace(CloudState::SignedOut { error: None });
        if let Some(stored) = stored {
            let _ = self
                .http
                .post(format!("{}/v1/auth/logout", self.url))
                .bearer_auth(stored.token)
                .json(&json!({}))
                .timeout(REQUEST_TIMEOUT)
                .send()
                .await;
        }
    }

    /// The account's machines; None when signed out or the cloud can't be reached. A revoked or expired token signs
    /// this app out.
    pub async fn machines(&self) -> Option<Vec<CloudMachine>> {
        let token = self.stored.lock().unwrap().as_ref()?.token.clone();
        let response = self
            .http
            .get(format!("{}/v1/machines", self.url))
            .bearer_auth(token)
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .ok()?;
        if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.lost_sign_in("Signed out: this app's access was revoked or expired.");
            return None;
        }
        #[derive(Deserialize)]
        struct List {
            machines: Vec<CloudMachine>,
        }
        Some(response.error_for_status().ok()?.json::<List>().await.ok()?.machines)
    }
}

impl Cloud {
    /// The account's access grant for this app's key, which machines of the account open sessions with: the one held
    /// while it has more than an hour left, unless `fresh` (a machine refused it), else a new one from the cloud.
    pub async fn grant(&self, fresh: bool) -> Result<String, String> {
        if !fresh
            && let Some(grant) = self.grant.lock().unwrap().as_ref()
            && grant.expires_at_ms - now_ms() > GRANT_MARGIN_MS
        {
            return Ok(grant.grant.clone());
        }
        let token = self
            .stored
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.token.clone())
            .ok_or("Sign in to use your machines.")?;
        let response = self
            .http
            .post(format!("{}/v1/auth/apps/grant", self.url))
            .bearer_auth(token)
            .json(&json!({ "clientPublicKey": self.client_public_key }))
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Could not reach your Cotta account for access to your machines: {e}"))?;
        let status = response.status();
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            grant: Option<String>,
            expires_at_ms: Option<i64>,
            error: Option<String>,
        }
        let answer = response.json::<Answer>().await.ok();
        let error = answer.as_ref().and_then(|a| a.error.clone());
        match (status.is_success(), answer) {
            (
                true,
                Some(Answer {
                    grant: Some(grant),
                    expires_at_ms: Some(expires_at_ms),
                    ..
                }),
            ) => {
                *self.grant.lock().unwrap() = Some(Grant {
                    grant: grant.clone(),
                    expires_at_ms,
                });
                Ok(grant)
            }
            _ if status == reqwest::StatusCode::UNAUTHORIZED => {
                self.lost_sign_in("Signed out: this app's access was revoked or expired.");
                Err("Sign in to use your machines.".to_owned())
            }
            // Signed in with another key than this app's now (its key was reset): only a new sign-in binds this one.
            _ if error.as_deref() == Some("client_key_mismatch") => {
                self.lost_sign_in("This app's key changed since it signed in: sign in again.");
                Err("Sign in to use your machines.".to_owned())
            }
            _ => Err(format!(
                "Your Cotta account didn't grant access to your machines ({}).",
                error.unwrap_or_else(|| status.as_u16().to_string())
            )),
        }
    }

    /// Approves a machine's registration (the code `cotta register` printed) for the signed-in account, as its
    /// activation page would; the machine's new id.
    pub async fn approve_registration(&self, user_code: &str) -> Result<String, String> {
        let token = self
            .stored
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.token.clone())
            .ok_or("Sign in to register machines.")?;
        let response = self
            .http
            .post(format!("{}/v1/machines/registrations/approve", self.url))
            .bearer_auth(token)
            .json(&json!({ "userCode": user_code }))
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Could not reach your Cotta account: {e}"))?;
        let status = response.status();
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            machine_id: Option<String>,
            error: Option<String>,
        }
        let answer: Answer = response.json().await.unwrap_or(Answer {
            machine_id: None,
            error: None,
        });
        match (status.is_success(), answer.machine_id, answer.error.as_deref()) {
            (true, Some(id), _) => Ok(id),
            (_, _, Some("machine_already_registered")) => {
                Err("This machine's key is already registered to another Cotta account. Remove it there first.".to_owned())
            }
            (_, _, Some("registration_not_found")) => Err("The registration expired. Try again.".to_owned()),
            _ if status == reqwest::StatusCode::UNAUTHORIZED => Err("Your sign-in expired. Sign in again.".to_owned()),
            _ => Err(format!("Your Cotta account refused the registration ({status}).")),
        }
    }

    /// Whether `machine_id` is one of the signed-in account's machines; None when that can't be told now.
    pub async fn owns(&self, machine_id: &str) -> Option<bool> {
        Some(self.machines().await?.iter().any(|m| m.machine_id == machine_id))
    }

    /// Tells the account how this app reaches its machines (shown in the console's topology); best effort.
    pub async fn report_connections(&self, connections: &[Connection]) {
        let Some(token) = self.stored.lock().unwrap().as_ref().map(|s| s.token.clone()) else {
            return;
        };
        let _ = self
            .http
            .put(format!("{}/v1/auth/apps/current/connections", self.url))
            .bearer_auth(token)
            .json(&json!({ "connections": connections }))
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await;
    }

    /// Removes a machine from the account (for every app of it); one already gone is fine.
    pub async fn remove_machine(&self, machine_id: &str) -> Result<(), String> {
        let token = self
            .stored
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.token.clone())
            .ok_or("Sign in to remove machines.")?;
        let response = self
            .http
            .delete(format!("{}/v1/machines/{machine_id}", self.url))
            .bearer_auth(token)
            .json(&json!({}))
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Could not reach your Cotta account: {e}"))?;
        match response.status() {
            status if status.is_success() || status == reqwest::StatusCode::NOT_FOUND => Ok(()),
            reqwest::StatusCode::UNAUTHORIZED => Err("Your sign-in expired. Sign in again.".to_owned()),
            status => Err(format!("Your Cotta account refused to remove it ({status}).")),
        }
    }
}

/// Waits for the browser's callback for this sign-in (anything else on the port is turned away); its code, or the
/// error the cloud sent.
async fn callback(listener: &tokio::net::TcpListener, state: &str) -> Result<String, String> {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else { continue };
        let mut head = Vec::new();
        let mut buffer = [0u8; 2048];
        let read = tokio::time::timeout(Duration::from_secs(5), async {
            while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 16 * 1024 {
                match stream.read(&mut buffer).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => head.extend_from_slice(&buffer[..n]),
                }
            }
        })
        .await;
        if read.is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&head);
        let target = text.lines().next().and_then(|line| line.split_whitespace().nth(1)).unwrap_or("/");
        let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok();
        let query = |name: &str| {
            url.as_ref()
                .and_then(|u| u.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned()))
        };
        let ours = url.as_ref().is_some_and(|u| u.path() == CALLBACK_PATH) && query("state").as_deref() == Some(state);
        if !ours {
            let _ = stream
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        }
        let code = query("code");
        let (status, title, body) = match &code {
            Some(_) => ("200 OK", "Signed in to Cotta", "You can close this tab and return to Cotta."),
            None => ("400 Bad Request", "Sign-in didn't finish", "Return to Cotta and try again."),
        };
        let page = format!(
            "<!doctype html><meta charset=\"utf-8\"><title>{title}</title><body style=\"font:15px -apple-system,system-ui,sans-serif;margin:4rem auto;max-width:28rem;color:#333\"><h1 style=\"font-size:1.3rem\">{title}</h1><p>{body}</p></body>"
        );
        let _ = stream
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                    page.len()
                )
                .as_bytes(),
            )
            .await;
        return code.ok_or_else(|| query("error").unwrap_or_else(|| "failed".to_owned()));
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A machine shows as user@name once its daemon says its user (each user of a host is a machine of its own).
    #[test]
    fn titles_a_machine_with_its_user() {
        let machine = |user: Option<&str>| -> CloudMachine {
            serde_json::from_value(json!({ "machineId": "m1", "name": "Mac.lan", "fingerprint": "SHA256:m", "user": user })).unwrap()
        };
        assert_eq!(machine(Some("imleon")).title(), "imleon@Mac.lan");
        assert_eq!(machine(None).title(), "Mac.lan");
    }

    /// A secret store in memory.
    pub(crate) struct Memory(pub(crate) Mutex<Option<Vec<u8>>>);

    impl SecretStore for Memory {
        fn load(&self) -> Result<Option<Vec<u8>>, crate::identity::IdentityError> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn save(&self, secret: &[u8]) -> Result<(), crate::identity::IdentityError> {
            *self.0.lock().unwrap() = Some(secret.to_vec());
            Ok(())
        }
        fn delete(&self) -> Result<(), crate::identity::IdentityError> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }

    static GRANTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    /// A stand-in cloud: answers the exchange (checking the PKCE verifier against the challenge the login carried) and
    /// the machine list.
    async fn fake_cloud(challenge: Arc<Mutex<Option<String>>>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    let n = stream.read(&mut buffer).await.unwrap();
                    request.extend_from_slice(&buffer[..n]);
                    let text = String::from_utf8_lossy(&request);
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let length = head
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse().unwrap())
                            })
                            .unwrap_or(0usize);
                        if body.len() >= length {
                            break;
                        }
                    }
                    if n == 0 {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&request).into_owned();
                let (head, body) = text.split_once("\r\n\r\n").unwrap();
                let answer = if head.starts_with("POST /v1/auth/app/exchange") {
                    let body: serde_json::Value = serde_json::from_str(body).unwrap();
                    let verifier = body["codeVerifier"].as_str().unwrap();
                    let expected = challenge.lock().unwrap().clone().unwrap();
                    assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())), expected);
                    assert_eq!(body["code"], "the-code");
                    assert_eq!(body["clientId"], "client-1");
                    r#"{"token":"tok","expiresAtMs":0,"account":{"githubLogin":"octo"}}"#.to_owned()
                } else if head.starts_with("POST /v1/auth/apps/grant") {
                    assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                    let body: serde_json::Value = serde_json::from_str(body).unwrap();
                    assert_eq!(body["clientPublicKey"], "pk-1");
                    let n = GRANTS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    // The first one is about to expire: the next ask gets a new one.
                    let expires = if n == 0 { now_ms() + 60_000 } else { now_ms() + 12 * 3600 * 1000 };
                    format!(r#"{{"grant":"g{n}","expiresAtMs":{expires}}}"#)
                } else if head.starts_with("POST /v1/machines/registrations/approve") {
                    assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                    let body: serde_json::Value = serde_json::from_str(body).unwrap();
                    assert_eq!(body["userCode"], "ABCD-EFGH");
                    r#"{"machineId":"m2"}"#.to_owned()
                } else if head.starts_with("PUT /v1/auth/apps/current/connections") {
                    assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                    let body: serde_json::Value = serde_json::from_str(body).unwrap();
                    assert_eq!(body, json!({ "connections": [{ "machineId": "m1", "connected": true }] }));
                    r#"{"ok":true,"accepted":1}"#.to_owned()
                } else if head.starts_with("DELETE /v1/machines/m1") {
                    assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                    r#"{"ok":true}"#.to_owned()
                } else if head.starts_with("GET /v1/machines") {
                    assert!(head.contains("Bearer tok") || head.contains("bearer tok"));
                    r#"{"machines":[{"machineId":"m1","name":"tw","fingerprint":"SHA256:x","online":true,"addresses":[{"url":"https://10.0.0.5:3443","certificateFingerprint":"sha256:ab","interface":"en0"},{"url":"https://10.0.1.5:3443","certificateFingerprint":"sha256:ab","removing":true}],"platform":"linux"}]}"#.to_owned()
                } else {
                    "{}".to_owned()
                };
                let _ = stream
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                            answer.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });
        url
    }

    #[tokio::test]
    async fn signs_in_through_the_browser() {
        let challenge: Arc<Mutex<Option<String>>> = Arc::default();
        let url = fake_cloud(challenge.clone()).await;
        // The "browser": goes straight back to the app's callback, as the cloud would after GitHub.
        let open: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |login: String| {
            let login = url::Url::parse(&login).unwrap();
            let query = |name: &str| login.query_pairs().find(|(k, _)| k == name).unwrap().1.into_owned();
            *challenge.lock().unwrap() = Some(query("challenge"));
            let back = format!("{}?state={}&code=the-code", query("redirect"), query("state"));
            tokio::spawn(async move {
                // A stray request first: turned away, the sign-in keeps waiting.
                let _ = reqwest::get(back.replace("state=", "state=wrong")).await;
                reqwest::get(back).await.unwrap();
            });
        });
        let cloud = Cloud::new(
            url,
            Box::new(Memory(Mutex::new(None))),
            "Cotta on test".into(),
            "client-1".into(),
            "pk-1".into(),
            open,
        );
        cloud.sign_in().await;
        assert_eq!(
            *cloud.state.borrow(),
            CloudState::SignedIn {
                github_login: "octo".into()
            }
        );
        let machines = cloud.machines().await.unwrap();
        let usable: Vec<&CloudAddress> = machines[0].usable_addresses().collect();
        assert_eq!(usable.len(), 1);
        assert_eq!(usable[0].interface.as_deref(), Some("en0"));
        assert_eq!(host_port(&usable[0].url), "10.0.0.5:3443");
        assert_eq!(cloud.grant(false).await, Ok("g0".to_owned()));
        assert_eq!(cloud.grant(false).await, Ok("g1".to_owned()));
        assert_eq!(cloud.grant(false).await, Ok("g1".to_owned()));
        assert_eq!(cloud.grant(true).await, Ok("g2".to_owned()));
        assert_eq!(cloud.approve_registration("ABCD-EFGH").await, Ok("m2".to_owned()));
        assert_eq!(cloud.owns("m1").await, Some(true));
        assert_eq!(cloud.owns("m9").await, Some(false));
        cloud
            .report_connections(&[Connection {
                machine_id: "m1".into(),
                connected: true,
            }])
            .await;
        assert_eq!(cloud.remove_machine("m1").await, Ok(()));
    }
}
