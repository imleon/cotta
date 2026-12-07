//! The machine's long-lived Ed25519 key: the daemon's equivalent of an SSH host key. It signs registrations and
//! heartbeats; its fingerprint is what users compare out of band. Kept as the TS daemon keeps it (a PKCS#8 PEM in a
//! 0600 file), so the switchover release keeps the machine's identity.
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ed25519_dalek::{Signer, SigningKey};

use crate::home::{Home, private_dir};

/// PKCS#8 for an Ed25519 key is this fixed prefix and the 32-byte seed (RFC 8410).
const PKCS8_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];

pub struct MachineIdentity {
    key: SigningKey,
    /// The raw public key, base64url.
    pub public_key: String,
    /// `SHA256:` and the key's id.
    pub fingerprint: String,
}

impl MachineIdentity {
    pub fn from_seed(seed: [u8; 32]) -> MachineIdentity {
        let key = SigningKey::from_bytes(&seed);
        let raw = key.verifying_key().to_bytes();
        MachineIdentity {
            key,
            public_key: URL_SAFE_NO_PAD.encode(raw),
            fingerprint: cotta_auth::key_fingerprint(&raw),
        }
    }

    /// Signs `message`, base64url.
    pub fn sign(&self, message: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(self.key.sign(message).to_bytes())
    }

    /// Loads the machine key, creating it (and its 0700 directory) on first use. A key that is there but unreadable is
    /// an error, never silently replaced: that would change the machine's identity.
    pub fn load_or_create(home: &Home) -> anyhow::Result<MachineIdentity> {
        let path = home.machine_key();
        if !path.exists() {
            private_dir(&home.identity_dir())?;
            let seed = SigningKey::generate(&mut rand::rngs::OsRng).to_bytes();
            create_exclusive(&path, pem(&seed).as_bytes())?;
        }
        let text = std::fs::read_to_string(&path)?;
        let seed = parse_pem(&text).ok_or_else(|| anyhow::anyhow!("The machine key at {} is not an Ed25519 key", path.display()))?;
        Ok(MachineIdentity::from_seed(seed))
    }
}

/// The key as a PKCS#8 PEM, as Node writes it.
fn pem(seed: &[u8; 32]) -> String {
    let mut der = PKCS8_PREFIX.to_vec();
    der.extend_from_slice(seed);
    format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n", STANDARD.encode(der))
}

/// The seed of a PKCS#8 PEM Ed25519 key; `None` for anything else.
fn parse_pem(text: &str) -> Option<[u8; 32]> {
    let body: String = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
        .collect();
    if !text.contains("-----BEGIN PRIVATE KEY-----") {
        return None;
    }
    let der = STANDARD.decode(body).ok()?;
    der.strip_prefix(&PKCS8_PREFIX)?.try_into().ok()
}

/// Creates a 0600 file that must not exist yet: of two processes creating the key at once, one wins and the other
/// reads its key.
fn create_exclusive(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    match std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path) {
        Ok(mut file) => {
            file.write_all(bytes)?;
            file.sync_all()
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Written by Node's crypto (the TS daemon) for the seed [9; 32].
    const NODE_PEM: &str =
        "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ\n-----END PRIVATE KEY-----\n";

    #[test]
    fn reads_the_key_the_ts_daemon_wrote() {
        let identity = MachineIdentity::from_seed(parse_pem(NODE_PEM).unwrap());
        assert_eq!(identity.public_key, "_RckOFqgx1tk-3jNYC-h2ZH96_drE8WO1wLqyDXp9hg");
        assert_eq!(identity.fingerprint, "SHA256:28KYJRxRMhtyZueNHBUcK2Kv-MuVspMJbTRjAYVE-s4");
        assert_eq!(pem(&[9; 32]), NODE_PEM);
    }

    #[test]
    fn keeps_the_key_it_made() {
        let root = std::env::temp_dir().join(format!("cotta-identity-{}", rand::random::<u64>()));
        let home = Home { root: root.clone() };
        let first = MachineIdentity::load_or_create(&home).unwrap();
        let again = MachineIdentity::load_or_create(&home).unwrap();
        assert_eq!(first.fingerprint, again.fingerprint);
        std::fs::write(home.machine_key(), "garbage").unwrap();
        assert!(MachineIdentity::load_or_create(&home).is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}
