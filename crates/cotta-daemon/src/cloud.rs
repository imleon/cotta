//! The machine and its Cotta account (docs/next-generation/machine-lifecycle.md §4): registering by device code
//! (`cotta register`), and the signed heartbeat that keeps the account's view of the machine current and brings back
//! what the account decided (its trust, revocations, listeners to drop, an update). Only metadata goes to the cloud.
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::home::Home;
use crate::identity::MachineIdentity;
use crate::record::{self, MachineRecord, RecordReader};

pub const DEFAULT_CLOUD_URL: &str = "https://cotta-cloud.lostleon.workers.dev";
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
pub const HEARTBEAT_SIGNATURE_HEADER: &str = "Cotta-Signature";
/// How often the loop looks at the registration file: a new registration is reported at once, not a minute later.
const RECORD_CHECK_INTERVAL: Duration = Duration::from_secs(2);

/// The cloud to use: given, else `COTTA_CLOUD_URL`, else Cotta's.
pub fn cloud_url(given: Option<&str>) -> String {
    let url = given
        .map(str::to_owned)
        .or_else(|| std::env::var("COTTA_CLOUD_URL").ok().filter(|v| !v.is_empty()))
        .unwrap_or_else(|| DEFAULT_CLOUD_URL.to_owned());
    url.trim_end_matches('/').to_owned()
}

pub fn http_client() -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder().timeout(Duration::from_secs(10)).build()?)
}

pub fn platform() -> &'static str {
    if cfg!(target_os = "macos") { "darwin" } else { "linux" }
}

/// The host name, for the account to follow; `None` when it isn't one the cloud takes (empty, control characters).
pub fn hostname() -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is writable for its whole length, and gethostname writes at most that much.
    if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
        return None;
    }
    let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
    let name: String = String::from_utf8_lossy(&buffer[..end]).trim().chars().take(100).collect();
    (!name.is_empty() && !name.chars().any(char::is_control)).then_some(name)
}

/// The OS user the daemon runs as: each user of a host runs a daemon of their own, a machine of its own.
pub fn user() -> Option<String> {
    // SAFETY: getpwuid returns null or a pointer to a static record, read at once.
    let name = unsafe {
        let entry = libc::getpwuid(libc::getuid());
        if entry.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr((*entry).pw_name).to_string_lossy().into_owned()
    };
    let valid = !name.is_empty() && name.len() <= 64 && !name.chars().any(|c| c.is_whitespace() || c.is_control());
    valid.then_some(name)
}

pub fn now_ms() -> u64 {
    crate::auth::now_ms()
}

/// Where `cotta register` tells the user what to do, and why it stopped.
pub trait RegisterOutput {
    fn log(&mut self, line: &str);
    fn error(&mut self, line: &str);
}

pub struct Console;

impl RegisterOutput for Console {
    fn log(&mut self, line: &str) {
        println!("{line}");
    }
    fn error(&mut self, line: &str) {
        eprintln!("{line}");
    }
}

pub struct Registration<'a> {
    pub home: &'a Home,
    pub identity: &'a MachineIdentity,
    pub cloud_url: String,
    pub name: Option<String>,
    /// Register again though a record exists (the account lost the machine); the record is replaced only on success.
    pub replace: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Started {
    registration_id: String,
    verification_url: String,
    expires_at_ms: u64,
    poll_interval_ms: u64,
}

/// `cotta register`: binds this machine to an account by device code. Proves it holds the machine key, prints the
/// link (the app finds `/activate?code=` in it and approves it with its own account) and waits for the approval.
/// Returns the exit code. The wording is the TS daemon's: the app reads it.
pub async fn register(registration: Registration<'_>, out: &mut dyn RegisterOutput) -> anyhow::Result<i32> {
    let Registration {
        home,
        identity,
        cloud_url,
        name,
        replace,
    } = registration;
    if let Some(existing) = record::read(home)?
        && !replace
    {
        out.log(&format!(
            "This machine is already registered ({} at {}).",
            existing.machine_id, existing.cloud_url
        ));
        return Ok(0);
    }
    let client = http_client()?;
    let timestamp_ms = now_ms();
    let name: String = name
        .or_else(hostname)
        .unwrap_or_else(|| "Cotta machine".into())
        .trim()
        .chars()
        .take(100)
        .collect();
    let mut body = json!({
        "publicKey": identity.public_key,
        "name": name,
        "platform": platform(),
        "timestampMs": timestamp_ms,
        "signature": identity.sign(cotta_auth::machine_registration_message(&identity.public_key, timestamp_ms).as_bytes()),
    });
    if let Some(user) = user() {
        body["user"] = json!(user);
    }
    let response = match client
        .post(format!("{cloud_url}/v1/machines/registrations"))
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            out.error(&format!("Could not reach {cloud_url} ({error})."));
            out.error(
                "If this machine reaches the internet through a proxy, set HTTPS_PROXY in your shell profile; Cotta reads it from there.",
            );
            return Ok(1);
        }
    };
    if response.status() == reqwest::StatusCode::CONFLICT {
        out.error("This machine key is already registered to an account. Remove the machine in the cloud, or reset this machine identity, before registering again.");
        return Ok(1);
    }
    if !response.status().is_success() {
        let status = response.status().as_u16();
        out.error(&format!(
            "Registration failed: {status} {}",
            response.text().await.unwrap_or_default()
        ));
        return Ok(1);
    }
    let started: Started = response.json().await?;
    out.log(&format!(
        "To register this machine, open:\n\n  {}\n\nand check that the page shows this machine's fingerprint:\n\n  {}\n",
        started.verification_url, identity.fingerprint
    ));
    while now_ms() < started.expires_at_ms {
        tokio::time::sleep(Duration::from_millis(started.poll_interval_ms)).await;
        let poll_url = format!("{cloud_url}/v1/machines/registrations/{}/poll", started.registration_id);
        // A failed poll (a network hiccup) is retried at the next interval.
        let Ok(poll) = client.post(poll_url).send().await else { continue };
        if !poll.status().is_success() {
            continue;
        }
        let Ok(result) = poll.json::<Value>().await else { continue };
        match result["status"].as_str() {
            Some("approved") => {
                let machine_id = result["machineId"].as_str().unwrap_or_default().to_owned();
                // The account and keys may be missing from an older cloud: the next heartbeat brings them.
                let record = MachineRecord {
                    machine_id: machine_id.clone(),
                    cloud_url: cloud_url.clone(),
                    registered_at_ms: now_ms(),
                    account_id: result["accountId"].as_str().map(str::to_owned),
                    grant_keys: serde_json::from_value(result["grantKeys"].clone()).ok(),
                    grant_revocations: None,
                };
                record::write(home, &record)?;
                out.log(&format!("Registered as {machine_id}."));
                return Ok(0);
            }
            Some("expired") => break,
            _ => {}
        }
    }
    out.error("The registration code expired. Run cotta register again.");
    Ok(1)
}

/// Where apps reach this machine directly, with the certificate they pin (see the direct listener).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectAddress {
    pub url: String,
    pub certificate_fingerprint: String,
    pub interface: String,
    pub added_at_ms: u64,
}

/// What the account asked of the machine in a heartbeat reply, for the parts that carry it out.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Requests {
    /// Interfaces to stop listening on: only those added there at or before `requested_at_ms`.
    pub remove_listeners: Vec<(String, u64)>,
    /// The release the account asked this machine to update to.
    pub update: Option<String>,
}

pub struct Beat<'a> {
    pub client: &'a reqwest::Client,
    pub home: &'a Home,
    pub identity: &'a MachineIdentity,
    pub record: &'a MachineRecord,
    pub version: &'a str,
    pub addresses: Vec<DirectAddress>,
    /// An installed build that can update itself when the account asks.
    pub updatable: bool,
}

/// One signed heartbeat: the HTTP status (0 when the cloud could not be reached) and what the account asked.
pub async fn heartbeat(beat: Beat<'_>) -> (u16, Requests) {
    let mut body = json!({
        "timestampMs": now_ms(),
        "version": beat.version,
        "platform": platform(),
        "updatable": beat.updatable,
    });
    if let Some(user) = user() {
        body["user"] = json!(user);
    }
    if let Some(name) = hostname() {
        body["name"] = json!(name);
    }
    // Sent only when there are some, so a machine without direct connections sends what any cloud version accepts.
    if !beat.addresses.is_empty() {
        body["addresses"] = json!(beat.addresses);
    }
    let text = body.to_string();
    let message = cotta_auth::machine_heartbeat_message(&beat.record.machine_id, &cotta_auth::sha256_hex(text.as_bytes()));
    let url = format!(
        "{}/v1/machines/{}/heartbeat",
        beat.record.cloud_url,
        url_segment(&beat.record.machine_id)
    );
    let sent = beat
        .client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(HEARTBEAT_SIGNATURE_HEADER, beat.identity.sign(message.as_bytes()))
        .body(text)
        .send()
        .await;
    let Ok(response) = sent else { return (0, Requests::default()) };
    let status = response.status().as_u16();
    let reply: Value = response.json().await.unwrap_or(Value::Null);
    let requests = apply_reply(beat.home, beat.record, status, &reply);
    (status, requests)
}

/// Keeps the machine record in step with the cloud: the account and its trust from a reply, and a machine the cloud no
/// longer knows (removed from the account) loses its registration, so no app of that account gets in. Only the
/// registration the heartbeat was for: one made meanwhile stays.
pub fn apply_reply(home: &Home, sent_for: &MachineRecord, status: u16, reply: &Value) -> Requests {
    let current = || record::read(home).ok().flatten().filter(|r| r.machine_id == sent_for.machine_id);
    if status == 404 {
        if reply["error"] == "machine_not_registered" && current().is_some() {
            let _ = std::fs::remove_file(home.machine_record());
        }
        return Requests::default();
    }
    if status != 200 || reply["ok"] != true {
        return Requests::default();
    }
    let requests = Requests {
        remove_listeners: reply["removeListeners"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|r| Some((r["interface"].as_str()?.to_owned(), r["requestedAtMs"].as_u64()?)))
                    .collect()
            })
            .unwrap_or_default(),
        update: reply["update"]["version"].as_str().map(str::to_owned),
    };
    let (Some(account_id), Ok(grant_keys)) = (
        reply["accountId"].as_str(),
        serde_json::from_value::<Vec<cotta_auth::GrantKey>>(reply["grantKeys"].clone()),
    ) else {
        return requests;
    };
    let grant_revocations = serde_json::from_value(reply["grantRevocations"].clone()).unwrap_or_default();
    if let Some(record) = current() {
        let next = MachineRecord {
            account_id: Some(account_id.to_owned()),
            grant_keys: Some(grant_keys),
            grant_revocations: Some(grant_revocations),
            ..record.clone()
        };
        if next != record {
            let _ = record::write(home, &next);
        }
    }
    requests
}

/// A path segment, percent-encoded (machine ids are plain, but nothing is assumed).
fn url_segment(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What the heartbeat loop needs from the rest of the daemon.
pub struct HeartbeatInput {
    pub home: Home,
    pub identity: std::sync::Arc<MachineIdentity>,
    pub records: std::sync::Arc<RecordReader>,
    pub version: String,
    pub addresses: Box<dyn Fn() -> Vec<DirectAddress> + Send + Sync>,
    pub updatable: bool,
    pub on_requests: Box<dyn Fn(Requests) + Send + Sync>,
    pub interval: Duration,
    /// Beats at once when notified: where the machine listens changed, so the account's apps learn it now.
    pub now: std::sync::Arc<tokio::sync::Notify>,
}

/// Sends a heartbeat now and then every interval while the daemon runs, and at once when the registration changes
/// (`cotta register` ran, or the machine left its account), so the account shows a newly registered machine without
/// waiting a minute. An unregistered machine sends nothing. Failures never affect local operation; only a change of
/// outcome is logged, so an offline cloud does not flood the log.
pub async fn run_heartbeat(input: HeartbeatInput) {
    let client = match http_client() {
        Ok(client) => client,
        Err(error) => {
            eprintln!("Cloud heartbeat disabled: {error}");
            return;
        }
    };
    let mut last_status: Option<u16> = None;
    let mut last_machine: Option<String> = None;
    let mut next_beat = tokio::time::Instant::now();
    loop {
        let record = input.records.current();
        let machine = record.as_ref().map(|r| r.machine_id.clone());
        if machine != last_machine {
            last_machine = machine;
            last_status = None;
            next_beat = tokio::time::Instant::now();
        }
        if let Some(record) = record
            && tokio::time::Instant::now() >= next_beat
        {
            next_beat = tokio::time::Instant::now() + input.interval;
            let (status, requests) = heartbeat(Beat {
                client: &client,
                home: &input.home,
                identity: &input.identity,
                record: &record,
                version: &input.version,
                addresses: (input.addresses)(),
                updatable: input.updatable,
            })
            .await;
            (input.on_requests)(requests);
            if last_status != Some(status) {
                match status {
                    200 => println!("Cloud heartbeat ok ({})", record.machine_id),
                    404 => println!(
                        "This machine is no longer on a Cotta account; no app can use it until it is registered again (cotta register)."
                    ),
                    0 => println!("Cloud heartbeat failed (unreachable); local operation continues."),
                    _ => println!("Cloud heartbeat failed ({status}); local operation continues."),
                }
                last_status = Some(status);
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(RECORD_CHECK_INTERVAL.min(input.interval)) => {}
            _ = input.now.notified() => next_beat = tokio::time::Instant::now(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;

    use super::*;

    fn home() -> Home {
        let root = std::env::temp_dir().join(format!("cotta-cloud-{}", rand::random::<u64>()));
        std::fs::create_dir_all(root.join("identity")).unwrap();
        Home { root }
    }

    /// A cloud on a loopback port, for one test.
    async fn cloud(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        url
    }

    struct Captured(Vec<String>, Vec<String>);

    impl RegisterOutput for Captured {
        fn log(&mut self, line: &str) {
            self.0.push(line.to_owned());
        }
        fn error(&mut self, line: &str) {
            self.1.push(line.to_owned());
        }
    }

    #[tokio::test]
    async fn registers_once_approved() {
        let home = home();
        let identity = MachineIdentity::from_seed([3; 32]);
        let polls = Arc::new(Mutex::new(0));
        let signed = Arc::new(Mutex::new(false));
        let router = Router::new()
            .route(
                "/v1/machines/registrations",
                post({
                    let signed = signed.clone();
                    move |axum::Json(body): axum::Json<Value>| async move {
                        let message = cotta_auth::machine_registration_message(
                            body["publicKey"].as_str().unwrap(),
                            body["timestampMs"].as_u64().unwrap(),
                        );
                        *signed.lock().unwrap() = cotta_auth::verify_ed25519(
                            body["publicKey"].as_str().unwrap(),
                            message.as_bytes(),
                            body["signature"].as_str().unwrap(),
                        );
                        axum::Json(json!({
                            "registrationId": "r1", "userCode": "ABCD", "verificationUrl": "https://cloud/activate?code=ABCD",
                            "expiresAtMs": now_ms() + 60_000, "pollIntervalMs": 10,
                        }))
                    }
                }),
            )
            .route(
                "/v1/machines/registrations/r1/poll",
                post({
                    let polls = polls.clone();
                    move || async move {
                        let mut polls = polls.lock().unwrap();
                        *polls += 1;
                        axum::Json(if *polls < 2 {
                            json!({ "status": "pending" })
                        } else {
                            json!({ "status": "approved", "machineId": "m1", "accountId": "acct",
                                    "grantKeys": [{ "kid": "k1", "publicKey": "key" }] })
                        })
                    }
                }),
            );
        let url = cloud(router).await;
        let mut out = Captured(vec![], vec![]);
        let registration = Registration {
            home: &home,
            identity: &identity,
            cloud_url: url.clone(),
            name: Some("test".into()),
            replace: false,
        };
        assert_eq!(register(registration, &mut out).await.unwrap(), 0);
        assert!(*signed.lock().unwrap());
        // The app finds the link in the output.
        assert!(out.0.iter().any(|l| l.contains("/activate?code=ABCD")));
        let record = record::read(&home).unwrap().unwrap();
        assert_eq!((record.machine_id.as_str(), record.cloud_url.as_str()), ("m1", url.as_str()));
        assert_eq!(record.trust().unwrap().account_id, "acct");
        // Registered already: nothing to do without --replace.
        let again = Registration {
            home: &home,
            identity: &identity,
            cloud_url: url,
            name: None,
            replace: false,
        };
        assert_eq!(register(again, &mut out).await.unwrap(), 0);
        assert!(out.0.last().unwrap().starts_with("This machine is already registered (m1"));
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[tokio::test]
    async fn heartbeats_are_signed_and_bring_the_account_back() {
        let home = home();
        let identity = MachineIdentity::from_seed([3; 32]);
        let public_key = identity.public_key.clone();
        let router = Router::new().route(
            "/v1/machines/m1/heartbeat",
            post(move |headers: HeaderMap, body: String| async move {
                let message = cotta_auth::machine_heartbeat_message("m1", &cotta_auth::sha256_hex(body.as_bytes()));
                let signature = headers[HEARTBEAT_SIGNATURE_HEADER].to_str().unwrap();
                if !cotta_auth::verify_ed25519(&public_key, message.as_bytes(), signature) {
                    return (StatusCode::UNAUTHORIZED, axum::Json(json!({ "error": "invalid_signature" })));
                }
                let sent: Value = serde_json::from_str(&body).unwrap();
                assert_eq!(sent["addresses"][0]["interface"], "en0");
                (
                    StatusCode::OK,
                    axum::Json(json!({
                        "ok": true, "serverTimeMs": 1, "accountId": "acct",
                        "grantKeys": [{ "kid": "k1", "publicKey": "key" }],
                        "grantRevocations": [{ "clientId": "c1", "revokedAtMs": 5 }],
                        "removeListeners": [{ "interface": "en0", "requestedAtMs": 7 }],
                        "update": { "version": "0.3.0", "requestedAtMs": 8 },
                    })),
                )
            }),
        );
        let url = cloud(router).await;
        let record = MachineRecord {
            machine_id: "m1".into(),
            cloud_url: url,
            registered_at_ms: 1,
            account_id: None,
            grant_keys: None,
            grant_revocations: None,
        };
        record::write(&home, &record).unwrap();
        let client = http_client().unwrap();
        let (status, requests) = heartbeat(Beat {
            client: &client,
            home: &home,
            identity: &identity,
            record: &record,
            version: "0.2.0",
            addresses: vec![DirectAddress {
                url: "https://10.0.0.2:3443".into(),
                certificate_fingerprint: "sha256:x".into(),
                interface: "en0".into(),
                added_at_ms: 3,
            }],
            updatable: true,
        })
        .await;
        assert_eq!(status, 200);
        assert_eq!(requests.remove_listeners, vec![("en0".to_owned(), 7)]);
        assert_eq!(requests.update.as_deref(), Some("0.3.0"));
        let trust = record::read(&home).unwrap().unwrap().trust().unwrap();
        assert_eq!(trust.account_id, "acct");
        assert!(trust.revoked_since("c1", 5));
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[test]
    fn a_machine_removed_from_its_account_forgets_only_that_registration() {
        let home = home();
        let old = MachineRecord {
            machine_id: "m1".into(),
            cloud_url: "https://cloud".into(),
            registered_at_ms: 1,
            account_id: None,
            grant_keys: None,
            grant_revocations: None,
        };
        let removed = json!({ "error": "machine_not_registered" });
        // Registered again meanwhile: the newer registration stays.
        let newer = MachineRecord {
            machine_id: "m2".into(),
            ..old.clone()
        };
        record::write(&home, &newer).unwrap();
        apply_reply(&home, &old, 404, &removed);
        assert_eq!(record::read(&home).unwrap().unwrap().machine_id, "m2");
        record::write(&home, &old).unwrap();
        apply_reply(&home, &old, 404, &json!({ "error": "other" }));
        assert!(record::read(&home).unwrap().is_some());
        apply_reply(&home, &old, 404, &removed);
        assert!(record::read(&home).unwrap().is_none());
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[tokio::test]
    async fn a_new_registration_is_reported_at_once() {
        let home = home();
        let beats = Arc::new(Mutex::new(0));
        let router = Router::new().route(
            "/v1/machines/m1/heartbeat",
            post({
                let beats = beats.clone();
                move || async move {
                    *beats.lock().unwrap() += 1;
                    axum::Json(json!({ "ok": true, "serverTimeMs": 1 }))
                }
            }),
        );
        let url = cloud(router).await;
        tokio::spawn(run_heartbeat(HeartbeatInput {
            home: home.clone(),
            identity: Arc::new(MachineIdentity::from_seed([3; 32])),
            records: Arc::new(RecordReader::new(home.clone())),
            version: "0.2.0".into(),
            addresses: Box::new(Vec::new),
            updatable: false,
            on_requests: Box::new(|_| {}),
            // Far longer than the test: only the registration itself can bring a beat.
            interval: Duration::from_secs(3600),
            now: Arc::new(tokio::sync::Notify::new()),
        }));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(*beats.lock().unwrap(), 0, "an unregistered machine sends nothing");
        let record = MachineRecord {
            machine_id: "m1".into(),
            cloud_url: url,
            registered_at_ms: 1,
            account_id: None,
            grant_keys: None,
            grant_revocations: None,
        };
        record::write(&home, &record).unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while *beats.lock().unwrap() == 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(*beats.lock().unwrap(), 1);
        let _ = std::fs::remove_dir_all(home.root);
    }
}
