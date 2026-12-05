//! TLS to a machine reached directly: its daemon has a self-signed certificate, so trust is the certificate itself,
//! pinned by its SHA-256 fingerprint when the app paired. The check runs in the handshake, before any request byte is
//! sent, so a token never reaches another machine. No session resumption: every connection shows its certificate.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};

/// What a pinned connection's error says when the certificate is another one; see `certificate_mismatch`.
pub(crate) const MISMATCH: &str = "cotta-certificate-mismatch";

/// `sha256:<hex>` of a certificate's DER, as daemons report it.
pub fn fingerprint(der: &[u8]) -> String {
    let digest = Sha256::digest(der);
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256:{hex}")
}

/// Whether an error (or its causes) is a pinned connection meeting another certificate.
pub fn certificate_mismatch(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(e) = current {
        if e.to_string().contains(MISMATCH) {
            return true;
        }
        current = e.source();
    }
    false
}

#[derive(Debug)]
struct Pin {
    /// None: accept any certificate and only note it (to learn it before pairing).
    expected: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl Pin {
    /// The handshake's signature, checked with the certificate's own key: proof the server holds the private key of
    /// the certificate pinned. Daemons make X.509 v1 certificates, which webpki doesn't read, so the key is taken
    /// from the certificate here; the certificate itself is trusted by its fingerprint, not by its fields.
    fn verify_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let key = subject_public_key(cert.as_ref()).ok_or(rustls::Error::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
        let algorithms = self
            .provider
            .signature_verification_algorithms
            .mapping
            .iter()
            .find(|(scheme, _)| *scheme == dss.scheme)
            .map(|(_, algorithms)| *algorithms)
            .ok_or(rustls::Error::PeerMisbehaved(
                rustls::PeerMisbehaved::SignedHandshakeWithUnadvertisedSigScheme,
            ))?;
        if algorithms
            .iter()
            .any(|algorithm| algorithm.verify_signature(key, message, dss.signature()).is_ok())
        {
            Ok(HandshakeSignatureValid::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(rustls::CertificateError::BadSignature))
        }
    }
}

/// One DER element at the start of `input`: its tag, its content, and what follows it.
fn der(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (length, rest) = if first < 0x80 {
        (first as usize, rest)
    } else {
        let count = (first & 0x7f) as usize;
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let length = rest[..count].iter().fold(0usize, |n, b| (n << 8) | *b as usize);
        (length, &rest[count..])
    };
    if rest.len() < length {
        return None;
    }
    Some((tag, &rest[..length], &rest[length..]))
}

/// The subjectPublicKey bits of an X.509 certificate (any version).
fn subject_public_key(certificate: &[u8]) -> Option<&[u8]> {
    const SEQUENCE: u8 = 0x30;
    let (SEQUENCE, certificate, _) = der(certificate)? else {
        return None;
    };
    let (SEQUENCE, mut tbs, _) = der(certificate)? else { return None };
    // version [0], present from v2 on
    if tbs.first() == Some(&0xa0) {
        tbs = der(tbs)?.2;
    }
    // serialNumber, signature, issuer, validity, subject
    for _ in 0..5 {
        tbs = der(tbs)?.2;
    }
    let (SEQUENCE, spki, _) = der(tbs)? else { return None };
    let (_, _, rest) = der(spki)?;
    let (0x03, bits, _) = der(rest)? else { return None };
    // No unused bits in a key.
    let (0, key) = bits.split_first()? else { return None };
    Some(key)
}

impl ServerCertVerifier for Pin {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let seen = fingerprint(end_entity.as_ref());
        *self.seen.lock().unwrap() = Some(seen.clone());
        match &self.expected {
            Some(expected) if *expected != seen => Err(rustls::Error::General(format!("{MISMATCH}: {seen}"))),
            _ => Ok(ServerCertVerified::assertion()),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.verify_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.verify_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

fn client(expected: Option<String>, seen: Arc<Mutex<Option<String>>>) -> reqwest::Client {
    // ring, like the rest of the app's TLS (reqwest's rustls); post-quantum key exchange would need aws-lc.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .expect("TLS versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pin { expected, seen, provider }))
        .with_no_client_auth();
    config.resumption = rustls::client::Resumption::disabled();
    reqwest::Client::builder()
        .use_preconfigured_tls(config)
        .no_proxy()
        .connect_timeout(Duration::from_secs(8))
        .build()
        .expect("http client")
}

/// An HTTP client that talks only to the certificate `fingerprint`.
pub fn pinned(fingerprint: &str) -> reqwest::Client {
    client(Some(fingerprint.to_owned()), Arc::default())
}

/// The fingerprint of the certificate at `origin` (`https://host:port`), trusting nothing there.
pub async fn peer_fingerprint(origin: &str) -> Result<String, String> {
    let seen: Arc<Mutex<Option<String>>> = Arc::default();
    let http = client(None, seen.clone());
    let result = http
        .get(format!("{origin}/api/v2/machine/health"))
        .timeout(Duration::from_secs(4))
        .send()
        .await;
    let fingerprint = seen.lock().unwrap().clone();
    match (fingerprint, result) {
        (Some(fingerprint), _) => Ok(fingerprint),
        (None, Err(error)) => Err(error.to_string()),
        (None, Ok(_)) => Err("no certificate".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_key_of_a_v1_certificate() {
        // A daemon's self-signed X.509 v1 certificate (P-256), as apps/daemon makes them.
        let pem = include_str!("../tests/v1-certificate.pem");
        let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        let der = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, body).unwrap();
        let key = subject_public_key(&der).unwrap();
        // An uncompressed P-256 point.
        assert_eq!(key.len(), 65);
        assert_eq!(key[0], 4);
        assert!(subject_public_key(&der[..der.len() - 10]).is_none());
    }

    #[test]
    fn fingerprints_like_the_daemon() {
        assert_eq!(
            fingerprint(b"abc"),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
