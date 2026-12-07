//! Admits the apps of this machine's account (docs/next-generation/machine-lifecycle.md §3). An app brings an access
//! grant signed by the cloud and signs a nonce bound to this machine's fingerprint with the key the grant names, so an
//! intercepted grant is useless. A short-lived bearer token then carries the session; every request re-checks it
//! against the account trust, so a revocation or the machine leaving its account takes effect at once. Tokens live in
//! memory and end with the daemon.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use cotta_auth::{AccountTrust, GrantRefusal};

const CHALLENGE_TTL_MS: u64 = 60 * 1000;
const MAX_OUTSTANDING_CHALLENGES: usize = 1000;

/// Why a request carries no working session (Machine API v2 error codes).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthFailure {
    Unauthorized,
    /// Open a new one with the grant: it expired, or the daemon restarted.
    SessionExpired,
    /// The app was revoked from the account, or the machine left it.
    AccessRevoked,
}

impl AuthFailure {
    pub fn code(self) -> &'static str {
        match self {
            AuthFailure::Unauthorized => "unauthorized",
            AuthFailure::SessionExpired => "session_expired",
            AuthFailure::AccessRevoked => "access_revoked",
        }
    }
}

/// Why no session opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionRefusal {
    Grant(GrantRefusal),
    ClientAuthenticationFailed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClientSession {
    pub client_id: String,
    pub account_id: String,
    pub grant_issued_at_ms: u64,
    pub expires_at_ms: u64,
}

pub struct Challenge {
    pub nonce: String,
    pub expires_at_ms: u64,
}

pub struct SessionRequest<'a> {
    pub client_id: &'a str,
    pub nonce: &'a str,
    pub signature: &'a str,
    pub grant: &'a str,
}

type Trust = Arc<dyn Fn() -> Option<AccountTrust> + Send + Sync>;
type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

pub struct Authenticator {
    trust: Trust,
    machine_fingerprint: String,
    now: Clock,
    challenges: Mutex<HashMap<String, (String, u64)>>,
    sessions: Mutex<HashMap<String, ClientSession>>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

impl Authenticator {
    pub fn new(trust: Trust, machine_fingerprint: String, now: Clock) -> Authenticator {
        Authenticator {
            trust,
            machine_fingerprint,
            now,
            challenges: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn sweep(&self, now: u64) {
        self.challenges.lock().unwrap().retain(|_, (_, expires)| *expires > now);
        self.sessions.lock().unwrap().retain(|_, s| s.expires_at_ms > now);
    }

    /// A single-use nonce; refused while the machine is on no account or too many are outstanding.
    pub fn challenge(&self, client_id: &str) -> Result<Challenge, &'static str> {
        let now = (self.now)();
        self.sweep(now);
        if (self.trust)().is_none() {
            return Err("machine_not_registered");
        }
        let mut challenges = self.challenges.lock().unwrap();
        if challenges.len() >= MAX_OUTSTANDING_CHALLENGES {
            return Err("too_many_challenges");
        }
        let nonce = random_token();
        let expires_at_ms = now + CHALLENGE_TTL_MS;
        challenges.insert(nonce.clone(), (client_id.to_owned(), expires_at_ms));
        Ok(Challenge { nonce, expires_at_ms })
    }

    /// Opens a session for a signed challenge and a grant. The nonce is used up whether or not the rest holds.
    pub fn open_session(&self, request: SessionRequest<'_>) -> Result<(String, u64), SessionRefusal> {
        let challenge = self.challenges.lock().unwrap().remove(request.nonce);
        let now = (self.now)();
        match challenge {
            Some((client_id, expires)) if client_id == request.client_id && expires > now => {}
            _ => return Err(SessionRefusal::ClientAuthenticationFailed),
        }
        let trust = (self.trust)();
        let payload = cotta_auth::verify_access_grant(request.grant, trust.as_ref(), now).map_err(SessionRefusal::Grant)?;
        if payload.client_id != request.client_id {
            return Err(SessionRefusal::ClientAuthenticationFailed);
        }
        let message = cotta_auth::client_auth_message(&self.machine_fingerprint, request.client_id, request.nonce);
        if !cotta_auth::verify_ed25519(&payload.client_public_key, message.as_bytes(), request.signature) {
            return Err(SessionRefusal::ClientAuthenticationFailed);
        }
        let token = random_token();
        let session = ClientSession {
            client_id: payload.client_id,
            account_id: payload.account_id,
            grant_issued_at_ms: payload.issued_at_ms,
            expires_at_ms: payload.expires_at_ms,
        };
        self.sessions.lock().unwrap().insert(token.clone(), session);
        Ok((token, payload.expires_at_ms))
    }

    /// Whether a session's app may still use this machine: same account, not revoked since its grant.
    pub fn still_allowed(&self, session: &ClientSession) -> bool {
        (self.trust)().is_some_and(|trust| {
            trust.account_id == session.account_id && !trust.revoked_since(&session.client_id, session.grant_issued_at_ms)
        })
    }

    /// The session behind a bearer token, or why there is none.
    pub fn check(&self, token: &str) -> Result<ClientSession, AuthFailure> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get(token).cloned().ok_or(AuthFailure::SessionExpired)?;
        if session.expires_at_ms <= (self.now)() {
            sessions.remove(token);
            return Err(AuthFailure::SessionExpired);
        }
        drop(sessions);
        if !self.still_allowed(&session) {
            self.sessions.lock().unwrap().remove(token);
            return Err(AuthFailure::AccessRevoked);
        }
        Ok(session)
    }
}

/// The token of an `Authorization: Bearer …` header.
pub fn bearer_token(header: Option<&str>) -> Option<&str> {
    let token = header?.strip_prefix("Bearer ")?.trim_start();
    let valid = (16..=128).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    valid.then_some(token)
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use base64::Engine;
    use cotta_auth::{GrantKey, GrantRevocation};
    use ed25519_dalek::{Signer, SigningKey};

    use super::*;

    /// A cloud (seed [1; 32]) and an app (seed [7; 32]) for tests: grants and challenge signatures.
    pub(crate) struct Fixture {
        cloud: SigningKey,
        client: SigningKey,
        pub client_id: String,
        pub client_public_key: String,
    }

    impl Fixture {
        pub(crate) fn new() -> Fixture {
            let client = SigningKey::from_bytes(&[7; 32]);
            let raw = client.verifying_key().to_bytes();
            Fixture {
                cloud: SigningKey::from_bytes(&[1; 32]),
                client_id: cotta_auth::key_id(&raw),
                client_public_key: URL_SAFE_NO_PAD.encode(raw),
                client,
            }
        }

        pub(crate) fn trust(&self) -> AccountTrust {
            AccountTrust {
                account_id: "acct-1".into(),
                grant_keys: vec![GrantKey {
                    kid: "k1".into(),
                    public_key: URL_SAFE_NO_PAD.encode(self.cloud.verifying_key().to_bytes()),
                }],
                grant_revocations: vec![],
            }
        }

        pub(crate) fn grant(&self, issued_at_ms: u64, expires_at_ms: u64) -> String {
            let payload = serde_json::json!({
                "v": 1, "kid": "k1", "accountId": "acct-1", "clientId": self.client_id,
                "clientPublicKey": self.client_public_key, "issuedAtMs": issued_at_ms, "expiresAtMs": expires_at_ms,
            });
            let encoded = URL_SAFE_NO_PAD.encode(payload.to_string());
            let signature = self.cloud.sign(cotta_auth::access_grant_message(&encoded).as_bytes());
            format!("{encoded}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
        }

        pub(crate) fn sign(&self, machine_fingerprint: &str, nonce: &str) -> String {
            let message = cotta_auth::client_auth_message(machine_fingerprint, &self.client_id, nonce);
            URL_SAFE_NO_PAD.encode(self.client.sign(message.as_bytes()).to_bytes())
        }
    }

    #[test]
    fn opens_a_session_and_ends_it_on_revocation() {
        let fixture = Fixture::new();
        let trust = Arc::new(Mutex::new(Some(fixture.trust())));
        let clock = Arc::new(AtomicU64::new(1_000));
        let authenticator = Authenticator::new(
            {
                let trust = trust.clone();
                Arc::new(move || trust.lock().unwrap().clone())
            },
            "SHA256:machine".into(),
            {
                let clock = clock.clone();
                Arc::new(move || clock.load(Ordering::SeqCst))
            },
        );
        let challenge = authenticator.challenge(&fixture.client_id).unwrap();
        let grant = fixture.grant(900, 100_000);
        let signature = fixture.sign("SHA256:machine", &challenge.nonce);
        let request = || SessionRequest {
            client_id: &fixture.client_id,
            nonce: &challenge.nonce,
            signature: &signature,
            grant: &grant,
        };
        let (token, _) = authenticator.open_session(request()).unwrap();
        // The nonce is single-use.
        assert_eq!(
            authenticator.open_session(request()),
            Err(SessionRefusal::ClientAuthenticationFailed)
        );
        assert!(authenticator.check(&token).is_ok());
        trust.lock().unwrap().as_mut().unwrap().grant_revocations.push(GrantRevocation {
            client_id: fixture.client_id.clone(),
            revoked_at_ms: 950,
        });
        assert_eq!(authenticator.check(&token), Err(AuthFailure::AccessRevoked));
        assert_eq!(authenticator.check(&token), Err(AuthFailure::SessionExpired));
    }

    #[test]
    fn refuses_a_signature_for_another_machine() {
        let fixture = Fixture::new();
        let trust = fixture.trust();
        let authenticator = Authenticator::new(Arc::new(move || Some(trust.clone())), "SHA256:machine".into(), Arc::new(|| 1_000));
        let challenge = authenticator.challenge(&fixture.client_id).unwrap();
        let grant = fixture.grant(900, 100_000);
        let signature = fixture.sign("SHA256:other", &challenge.nonce);
        let refused = authenticator.open_session(SessionRequest {
            client_id: &fixture.client_id,
            nonce: &challenge.nonce,
            signature: &signature,
            grant: &grant,
        });
        assert_eq!(refused, Err(SessionRefusal::ClientAuthenticationFailed));
    }

    #[test]
    fn admits_no_one_off_the_account() {
        let authenticator = Authenticator::new(Arc::new(|| None), "SHA256:machine".into(), Arc::new(|| 1_000));
        assert_eq!(authenticator.challenge("client").err(), Some("machine_not_registered"));
    }

    #[test]
    fn reads_bearer_tokens() {
        assert_eq!(bearer_token(Some("Bearer abcdefghijklmnop")), Some("abcdefghijklmnop"));
        assert_eq!(bearer_token(Some("Bearer short")), None);
        assert_eq!(bearer_token(Some("Basic abcdefghijklmnop")), None);
        assert_eq!(bearer_token(None), None);
    }
}
