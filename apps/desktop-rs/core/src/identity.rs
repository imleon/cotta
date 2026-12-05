//! This app's key, the client half of the SSH-like trust model: a machine keeps the public key as a trusted client,
//! and the app proves it holds the private key by signing a challenge. The key is kept in the Keychain (a 0600 file
//! in development builds, which have no stable code signature for the Keychain to trust).
use std::path::PathBuf;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    #[error("Cotta could not read its key from the Keychain: {0}")]
    Keychain(String),
    #[error("Cotta could not keep its key: {0}")]
    Io(#[from] std::io::Error),
    #[error("Cotta's stored key is damaged")]
    Damaged,
}

/// Where the private key's 32-byte seed is kept.
pub trait SecretStore: Send + Sync {
    fn load(&self) -> Result<Option<Vec<u8>>, IdentityError>;
    fn save(&self, secret: &[u8]) -> Result<(), IdentityError>;
    fn delete(&self) -> Result<(), IdentityError>;
}

pub struct KeychainStore {
    pub service: String,
    pub account: String,
}

impl SecretStore for KeychainStore {
    fn load(&self) -> Result<Option<Vec<u8>>, IdentityError> {
        match security_framework::passwords::get_generic_password(&self.service, &self.account) {
            Ok(secret) => Ok(Some(secret)),
            // errSecItemNotFound
            Err(error) if error.code() == -25300 => Ok(None),
            Err(error) => Err(IdentityError::Keychain(error.to_string())),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), IdentityError> {
        security_framework::passwords::set_generic_password(&self.service, &self.account, secret)
            .map_err(|error| IdentityError::Keychain(error.to_string()))
    }

    fn delete(&self) -> Result<(), IdentityError> {
        match security_framework::passwords::delete_generic_password(&self.service, &self.account) {
            Err(error) if error.code() != -25300 => Err(IdentityError::Keychain(error.to_string())),
            _ => Ok(()),
        }
    }
}

/// Development only: the seed in a 0600 file, unencrypted.
pub struct FileStore(pub PathBuf);

impl SecretStore for FileStore {
    fn load(&self) -> Result<Option<Vec<u8>>, IdentityError> {
        match std::fs::read(&self.0) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), IdentityError> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = self.0.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temporary = self.0.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(secret)?;
        std::fs::rename(temporary, &self.0)?;
        Ok(())
    }

    fn delete(&self) -> Result<(), IdentityError> {
        match std::fs::remove_file(&self.0) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    }
}

/// The store this build uses.
pub fn default_store() -> Box<dyn SecretStore> {
    store_for("client-key")
}

/// A secret of this app by name: a Keychain item, or a `<name>.dev` file in development builds.
pub fn store_for(name: &str) -> Box<dyn SecretStore> {
    if crate::paths::development() {
        Box::new(FileStore(crate::paths::data_dir().join(format!("{name}.dev"))))
    } else {
        Box::new(KeychainStore {
            service: crate::paths::BUNDLE_ID.to_owned(),
            account: name.to_owned(),
        })
    }
}

pub struct ClientIdentity {
    key: SigningKey,
    /// The raw public key, base64url: the form machines expect.
    pub public_key: String,
    /// A machine's id for this key: base64url SHA-256 of the raw public key.
    pub client_id: String,
}

impl ClientIdentity {
    pub fn from_seed(seed: [u8; 32]) -> ClientIdentity {
        let key = SigningKey::from_bytes(&seed);
        let raw = key.verifying_key().to_bytes();
        ClientIdentity {
            key,
            public_key: URL_SAFE_NO_PAD.encode(raw),
            client_id: URL_SAFE_NO_PAD.encode(Sha256::digest(raw)),
        }
    }

    pub fn generate() -> ClientIdentity {
        ClientIdentity::from_seed(SigningKey::generate(&mut rand::rngs::OsRng).to_bytes())
    }

    /// Signs `message` (UTF-8), base64url.
    pub fn sign(&self, message: &str) -> String {
        URL_SAFE_NO_PAD.encode(self.key.sign(message.as_bytes()).to_bytes())
    }

    pub fn load_or_create(store: &dyn SecretStore) -> Result<ClientIdentity, IdentityError> {
        if let Some(secret) = store.load()? {
            let seed: [u8; 32] = secret.try_into().map_err(|_| IdentityError::Damaged)?;
            return Ok(ClientIdentity::from_seed(seed));
        }
        let identity = ClientIdentity::generate();
        store.save(&identity.key.to_bytes())?;
        Ok(identity)
    }
}

/// What a trusted client signs to sign in: bound to one machine, one client and one nonce (`clientAuthMessageText`).
pub fn client_auth_message(machine_fingerprint: &str, client_id: &str, nonce: &str) -> String {
    format!("cotta-client-auth:v1\n{machine_fingerprint}\n{client_id}\n{nonce}")
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    use super::*;

    #[test]
    fn signs_what_the_daemon_verifies() {
        let identity = ClientIdentity::from_seed([7; 32]);
        let raw: [u8; 32] = URL_SAFE_NO_PAD.decode(&identity.public_key).unwrap().try_into().unwrap();
        let signature: [u8; 64] = URL_SAFE_NO_PAD.decode(identity.sign("hello")).unwrap().try_into().unwrap();
        VerifyingKey::from_bytes(&raw)
            .unwrap()
            .verify(b"hello", &Signature::from_bytes(&signature))
            .unwrap();
        assert_eq!(identity.client_id, URL_SAFE_NO_PAD.encode(Sha256::digest(raw)));
        assert_eq!(identity.public_key.len(), 43);
    }

    #[test]
    fn keeps_its_key() {
        let dir = std::env::temp_dir().join(format!("cotta-identity-{}", uuid::Uuid::new_v4()));
        let store = FileStore(dir.join("key"));
        let first = ClientIdentity::load_or_create(&store).unwrap();
        let again = ClientIdentity::load_or_create(&store).unwrap();
        assert_eq!(first.client_id, again.client_id);
        let _ = std::fs::remove_dir_all(dir);
    }
}
