//! The direct listener's TLS certificate: self-signed, made on first use beside the machine identity and kept, because
//! apps pin it by fingerprint (the machine reports it to the cloud). The files are the TS daemon's
//! (`direct-tls.key`, `direct-tls.crt`), so the switchover release keeps the certificate apps already pin.
use std::sync::Arc;

use rustls::ServerConfig;
use rustls::pki_types::CertificateDer;
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;

use crate::home::{Home, private_dir, write_atomic};

pub struct Certificate {
    pub key_pem: String,
    pub certificate_pem: String,
    /// `sha256:<hex>` of the certificate's DER: what apps pin.
    pub fingerprint: String,
}

impl Certificate {
    /// Loads the certificate, making it on first use. The key is published last, so a key present means the pair is
    /// whole: a certificate without one (a process that died between the two) is made again.
    pub fn load_or_create(home: &Home) -> anyhow::Result<Certificate> {
        let (key_path, certificate_path) = (home.certificate_key(), home.certificate());
        if !(key_path.exists() && certificate_path.exists()) {
            private_dir(&home.identity_dir())?;
            let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
            let mut params = rcgen::CertificateParams::default();
            params.distinguished_name = rcgen::DistinguishedName::new();
            params.distinguished_name.push(rcgen::DnType::CommonName, "Cotta daemon");
            // Pinning, not expiry, decides trust: valid from 2000 until the end of 9999 (RFC 5280's "no expiry"), so
            // a clock set wrong on either side never fails the handshake.
            params.not_before = rcgen::date_time_ymd(2000, 1, 1);
            params.not_after = rcgen::date_time_ymd(9999, 12, 31);
            let certificate = params.self_signed(&key)?;
            write_atomic(&certificate_path, certificate.pem().as_bytes(), 0o644)?;
            write_atomic(&key_path, key.serialize_pem().as_bytes(), 0o600)?;
        }
        let key_pem = std::fs::read_to_string(&key_path)?;
        let certificate_pem = std::fs::read_to_string(&certificate_path)?;
        let der = certificate_der(&certificate_pem)?;
        Ok(Certificate {
            fingerprint: cotta_auth::certificate_fingerprint(&der),
            key_pem,
            certificate_pem,
        })
    }

    /// The TLS configuration the listeners serve it with (HTTP/1.1 and HTTP/2).
    pub fn server_config(&self) -> anyhow::Result<Arc<ServerConfig>> {
        let certificate = CertificateDer::from(certificate_der(&self.certificate_pem)?);
        let key = rustls_pemfile::private_key(&mut self.key_pem.as_bytes())?
            .ok_or_else(|| anyhow::anyhow!("The direct listener's key holds no private key"))?;
        // ring, not aws-lc-rs: no C toolchain for the static Linux builds. Its lack of post-quantum key exchange is
        // what rustls 0.23.48 deprecates it for; the apps pin the certificate either way.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let signing_key = provider.key_provider.load_private_key(key)?;
        // Served as it is: `with_single_cert` parses the certificate to check the key matches, and refuses the X.509
        // v1 certificates the TS daemon made. Apps trust it by its pinned fingerprint, not its fields.
        let resolver = Arc::new(Single(Arc::new(CertifiedKey::new(vec![certificate], signing_key))));
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_cert_resolver(resolver);
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Ok(Arc::new(config))
    }
}

/// One certificate for every connection.
#[derive(Debug)]
struct Single(Arc<CertifiedKey>);

impl ResolvesServerCert for Single {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.clone())
    }
}

fn certificate_der(pem: &str) -> anyhow::Result<Vec<u8>> {
    let certificate = rustls_pemfile::certs(&mut pem.as_bytes())
        .next()
        .ok_or_else(|| anyhow::anyhow!("The direct listener's certificate file holds no certificate"))??;
    Ok(certificate.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_certificate_it_made() {
        let root = std::env::temp_dir().join(format!("cotta-certificate-{}", rand::random::<u64>()));
        let home = Home { root: root.clone() };
        let first = Certificate::load_or_create(&home).unwrap();
        let again = Certificate::load_or_create(&home).unwrap();
        assert_eq!(first.fingerprint, again.fingerprint);
        assert!(first.fingerprint.starts_with("sha256:") && first.fingerprint.len() == 71);
        first.server_config().unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    // An X.509 v1 certificate and its key, as the TS daemon makes them (a throwaway pair, for this test only).
    const TS_CERTIFICATE: &str = "-----BEGIN CERTIFICATE-----
MIIBJTCBzQIQcsoiZdqu58Y4Pjoevl1j4TAKBggqhkjOPQQDAjAXMRUwEwYDVQQD
DAxDb3R0YSBkYWVtb24wIBcNMjYxMjA2MDkxNTI2WhgPOTk5OTEyMzEyMzU5NTla
MBcxFTATBgNVBAMMDENvdHRhIGRhZW1vbjBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABCAi2SbY+c5+6xC6biMMLsTRv5SGnPWeeuKJsPf+Mgko2h0vtUVDCfryAFGX
4N/TUcsd+Hn4hu9t0ZeH+LAD7gkwCgYIKoZIzj0EAwIDRwAwRAIgK6vh6S5xNql5
qLaObvWibEiZ8jVuC6dXUT2Fzk545OMCIFD8hnLOfIn6nkxTZFKOBXN6mJ1GDjcY
ntXtgY75CGpl
-----END CERTIFICATE-----
";
    const TS_KEY: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgTD7DUhLnLLqJaSaV
d2wpYhbm3dFtNCNY8U0zWaM4vAChRANCAAQgItkm2PnOfusQum4jDC7E0b+Uhpz1
nnriibD3/jIJKNodL7VFQwn68gBRl+Df01HLHfh5+IbvbdGXh/iwA+4J
-----END PRIVATE KEY-----
";

    #[test]
    fn serves_the_certificate_the_ts_daemon_made() {
        let root = std::env::temp_dir().join(format!("cotta-certificate-{}", rand::random::<u64>()));
        let home = Home { root: root.clone() };
        std::fs::create_dir_all(home.identity_dir()).unwrap();
        std::fs::write(home.certificate(), TS_CERTIFICATE).unwrap();
        std::fs::write(home.certificate_key(), TS_KEY).unwrap();
        let certificate = Certificate::load_or_create(&home).unwrap();
        // As the TS daemon reported it.
        assert_eq!(
            certificate.fingerprint,
            "sha256:57e9ed5f8c0c743ff2727b9af718221f2cae564b6717b73d352a45f4f28e364e"
        );
        certificate.server_config().unwrap();
        let _ = std::fs::remove_dir_all(root);
    }
}
