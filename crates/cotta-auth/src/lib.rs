//! Cotta's identity and trust formats (docs/next-generation/machine-lifecycle.md), shared by the daemon and the app so
//! both sides sign and check the same bytes. Keys are Ed25519; public keys and signatures travel as base64url without
//! padding; a public key is its raw 32 bytes.
//!
//! - A key's **id** is base64url(SHA-256(raw public key)); its **fingerprint** is `SHA256:` and the id.
//! - A TLS certificate's fingerprint is `sha256:` and the hex SHA-256 of its DER bytes.
//! - Every signed message is domain-separated: a `cotta-…:v1` line, then its fields, one per line.
//! - An **access grant** is the cloud's statement that a client key belongs to an account; a machine of that account
//!   admits the client once it also signs the machine's challenge with that key ([`verify_access_grant`]).
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How far a signed timestamp may drift from the verifier's clock.
pub const CLOUD_SIGNATURE_MAX_SKEW_MS: u64 = 5 * 60 * 1000;

/// A key's id: base64url(SHA-256(raw public key)). A client key's id is its `clientId`.
pub fn key_id(raw_public_key: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(raw_public_key))
}

/// What users compare out of band: `SHA256:` and the key's id.
pub fn key_fingerprint(raw_public_key: &[u8]) -> String {
    format!("SHA256:{}", key_id(raw_public_key))
}

/// `sha256:<hex>` of a certificate's DER bytes: what apps pin and machines report.
pub fn certificate_fingerprint(der: &[u8]) -> String {
    let hex: String = Sha256::digest(der).iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256:{hex}")
}

/// What a client signs to open a session on one machine: bound to the machine, the client and a single-use nonce.
pub fn client_auth_message(machine_fingerprint: &str, client_id: &str, nonce: &str) -> String {
    format!("cotta-client-auth:v1\n{machine_fingerprint}\n{client_id}\n{nonce}")
}

/// What a machine signs to register: its key and the time.
pub fn machine_registration_message(public_key: &str, timestamp_ms: u64) -> String {
    format!("cotta-machine-registration:v1\n{public_key}\n{timestamp_ms}")
}

/// What a machine signs for a heartbeat: over the exact body bytes (their SHA-256 hex), so nothing can be swapped.
pub fn machine_heartbeat_message(machine_id: &str, body_sha256_hex: &str) -> String {
    format!("cotta-machine-heartbeat:v1\n{machine_id}\n{body_sha256_hex}")
}

/// The hex SHA-256 of a request body, for [`machine_heartbeat_message`].
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// What the cloud signs for a grant: the payload exactly as encoded.
pub fn access_grant_message(encoded_payload: &str) -> String {
    format!("cotta-access-grant:v1\n{encoded_payload}")
}

/// Whether `signature` (base64url) is `public_key`'s (raw, base64url) over `message`. Malformed input is `false`.
pub fn verify_ed25519(public_key: &str, message: &[u8], signature: &str) -> bool {
    let Some(key) = decode_key(public_key) else { return false };
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(signature) else {
        return false;
    };
    let Ok(bytes) = <[u8; 64]>::try_from(bytes) else { return false };
    key.verify(message, &Signature::from_bytes(&bytes)).is_ok()
}

/// A raw Ed25519 public key from its base64url form: exactly 43 characters, 32 bytes, a valid point.
pub fn decode_key(public_key: &str) -> Option<VerifyingKey> {
    if public_key.len() != 43 {
        return None;
    }
    let bytes: [u8; 32] = URL_SAFE_NO_PAD.decode(public_key).ok()?.try_into().ok()?;
    VerifyingKey::from_bytes(&bytes).ok()
}

/// One of the cloud's grant-signing public keys.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantKey {
    pub kid: String,
    pub public_key: String,
}

/// An app revoked from the account: its grants issued at or before `revoked_at_ms` no longer open sessions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantRevocation {
    pub client_id: String,
    pub revoked_at_ms: u64,
}

/// What a machine knows of its account: which it is, the keys grants are signed with, and the revoked apps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountTrust {
    pub account_id: String,
    pub grant_keys: Vec<GrantKey>,
    pub grant_revocations: Vec<GrantRevocation>,
}

impl AccountTrust {
    /// Whether the account revoked this app at or after a grant was issued.
    pub fn revoked_since(&self, client_id: &str, issued_at_ms: u64) -> bool {
        self.grant_revocations
            .iter()
            .any(|r| r.client_id == client_id && r.revoked_at_ms >= issued_at_ms)
    }
}

/// A grant's payload: a client key of an account, for a while.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessGrantPayload {
    pub v: u8,
    pub kid: String,
    pub account_id: String,
    pub client_id: String,
    pub client_public_key: String,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
}

/// Why a grant opens no session: Machine API v2 error codes of `POST /api/v2/auth/session`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantRefusal {
    MachineNotRegistered,
    GrantInvalid,
    GrantExpired,
    GrantRevoked,
    WrongAccount,
}

impl GrantRefusal {
    pub fn code(self) -> &'static str {
        match self {
            GrantRefusal::MachineNotRegistered => "machine_not_registered",
            GrantRefusal::GrantInvalid => "grant_invalid",
            GrantRefusal::GrantExpired => "grant_expired",
            GrantRefusal::GrantRevoked => "grant_revoked",
            GrantRefusal::WrongAccount => "wrong_account",
        }
    }
}

/// A grant (`<payload>.<signature>`, both base64url) split in two; `None` when it isn't shaped like one.
pub fn split_access_grant(grant: &str) -> Option<(&str, &str)> {
    let (payload, signature) = grant.split_once('.')?;
    let base64url = |s: &str| s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (!payload.is_empty() && payload.len() <= 2048 && signature.len() == 86 && base64url(payload) && base64url(signature))
        .then_some((payload, signature))
}

/// Checks a grant against a machine's account trust: signed by a current grant key, naming a key whose id it claims,
/// for this account, unexpired (a grant from the future beyond the allowed skew is not), and issued after any
/// revocation of its app.
pub fn verify_access_grant(grant: &str, trust: Option<&AccountTrust>, now_ms: u64) -> Result<AccessGrantPayload, GrantRefusal> {
    let trust = trust.ok_or(GrantRefusal::MachineNotRegistered)?;
    let (encoded, signature) = split_access_grant(grant).ok_or(GrantRefusal::GrantInvalid)?;
    let payload: AccessGrantPayload = URL_SAFE_NO_PAD
        .decode(encoded)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .filter(|p: &AccessGrantPayload| p.v == 1)
        .ok_or(GrantRefusal::GrantInvalid)?;
    let key = trust
        .grant_keys
        .iter()
        .find(|k| k.kid == payload.kid)
        .ok_or(GrantRefusal::GrantInvalid)?;
    if !verify_ed25519(&key.public_key, access_grant_message(encoded).as_bytes(), signature) {
        return Err(GrantRefusal::GrantInvalid);
    }
    let client_key = decode_key(&payload.client_public_key).ok_or(GrantRefusal::GrantInvalid)?;
    if key_id(client_key.as_bytes()) != payload.client_id {
        return Err(GrantRefusal::GrantInvalid);
    }
    if payload.account_id != trust.account_id {
        return Err(GrantRefusal::WrongAccount);
    }
    if payload.expires_at_ms <= now_ms || payload.issued_at_ms > now_ms + CLOUD_SIGNATURE_MAX_SKEW_MS {
        return Err(GrantRefusal::GrantExpired);
    }
    if trust.revoked_since(&payload.client_id, payload.issued_at_ms) {
        return Err(GrantRefusal::GrantRevoked);
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made by Node's crypto (the TS daemon and cloud): cloud key from seed [1; 32], client key from seed [7; 32].
    const CLOUD_KEY: &str = "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w";
    const CLIENT_KEY: &str = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw";
    const CLIENT_ID: &str = "_oEsEvOrTOasXbaaw1L5BssbEe9D-zPiUu9_9VImOIk";
    const GRANT: &str = "eyJ2IjoxLCJraWQiOiJrMSIsImFjY291bnRJZCI6ImFjY3QtMSIsImNsaWVudElkIjoiX29Fc0V2T3JUT2FzWGJhYXcxTDVCc3NiRWU5RC16UGlVdTlfOVZJbU9JayIsImNsaWVudFB1YmxpY0tleSI6IjZrcHNZLUtjVWdxLTlWQjdFeTdGLVpWSGRxNi12bnVTUWg3cWFSUkcwaXciLCJpc3N1ZWRBdE1zIjoxMDAwLCJleHBpcmVzQXRNcyI6MjAwMH0.DwIyHSo3oKUyxRtTQJTnIgao-v8sGJBi4TVxbba_EQq61iE94RIBDAF76yM0PbWKvWBodGpDZdgeGSwWYJhnDQ";
    const AUTH_SIGNATURE: &str = "YbuwtMyfNMPwZwNCbuE0CcKYFX_gjceiXhfLljkmvuFNlaL065YtP0ROvTQlDodDhQYONTtf7k1vNIJeeCBxDA";

    fn trust() -> AccountTrust {
        AccountTrust {
            account_id: "acct-1".into(),
            grant_keys: vec![GrantKey {
                kid: "k1".into(),
                public_key: CLOUD_KEY.into(),
            }],
            grant_revocations: vec![],
        }
    }

    #[test]
    fn ids_and_fingerprints_match_node() {
        let raw = URL_SAFE_NO_PAD.decode(CLIENT_KEY).unwrap();
        assert_eq!(key_id(&raw), CLIENT_ID);
        assert_eq!(key_fingerprint(&raw), format!("SHA256:{CLIENT_ID}"));
        assert_eq!(
            certificate_fingerprint(b"cert"),
            "sha256:06298432e8066b29e2223bcc23aa9504b56ae508fabf3435508869b9c3190e22"
        );
    }

    #[test]
    fn verifies_a_client_signature_made_by_node() {
        let message = client_auth_message("SHA256:machine", CLIENT_ID, "nonce-1");
        assert!(verify_ed25519(CLIENT_KEY, message.as_bytes(), AUTH_SIGNATURE));
        assert!(!verify_ed25519(CLIENT_KEY, b"other", AUTH_SIGNATURE));
        assert!(!verify_ed25519("short", message.as_bytes(), AUTH_SIGNATURE));
    }

    #[test]
    fn admits_a_grant_signed_by_the_cloud() {
        let payload = verify_access_grant(GRANT, Some(&trust()), 1500).unwrap();
        assert_eq!(payload.client_id, CLIENT_ID);
        assert_eq!(payload.account_id, "acct-1");
    }

    #[test]
    fn refuses_grants_as_the_daemon_does() {
        let check = |trust: Option<&AccountTrust>, now| verify_access_grant(GRANT, trust, now).unwrap_err();
        assert_eq!(check(None, 1500), GrantRefusal::MachineNotRegistered);
        assert_eq!(check(Some(&trust()), 2000), GrantRefusal::GrantExpired);
        let mut other = trust();
        other.account_id = "acct-2".into();
        assert_eq!(check(Some(&other), 1500), GrantRefusal::WrongAccount);
        let mut revoked = trust();
        revoked.grant_revocations.push(GrantRevocation {
            client_id: CLIENT_ID.into(),
            revoked_at_ms: 1000,
        });
        assert_eq!(check(Some(&revoked), 1500), GrantRefusal::GrantRevoked);
        revoked.grant_revocations[0].revoked_at_ms = 999;
        assert!(verify_access_grant(GRANT, Some(&revoked), 1500).is_ok());
        let mut rotated = trust();
        rotated.grant_keys[0].kid = "k2".into();
        assert_eq!(check(Some(&rotated), 1500), GrantRefusal::GrantInvalid);
        let tampered = GRANT.replacen("eyJ2", "eyJ3", 1);
        assert_eq!(
            verify_access_grant(&tampered, Some(&trust()), 1500).unwrap_err(),
            GrantRefusal::GrantInvalid
        );
        assert_eq!(
            verify_access_grant("not-a-grant", Some(&trust()), 1500).unwrap_err(),
            GrantRefusal::GrantInvalid
        );
    }
}
