//! The Cotta daemon, rewritten in Rust (docs/next-generation/daemon.md §6). This first part is the machine's identity
//! and the direct listener's door: health, and sessions for the account's apps.
pub mod auth;
pub mod certificate;
pub mod home;
pub mod identity;
pub mod record;
pub mod server;

use std::net::SocketAddr;
use std::sync::Arc;

use axum_server::tls_rustls::RustlsConfig;

/// The loopback port the TS daemon uses first; a development daemon passes another.
pub const DEFAULT_DIRECT_PORT: u16 = 3443;

/// Serves the Machine API on loopback (`127.0.0.1:port`) over TLS until the process is stopped.
pub async fn serve(home: home::Home, port: u16) -> anyhow::Result<()> {
    let identity = identity::MachineIdentity::load_or_create(&home)?;
    let certificate = certificate::Certificate::load_or_create(&home)?;
    let records = Arc::new(record::RecordReader::new(home.clone()));
    let state = Arc::new(server::ServerState {
        authenticator: auth::Authenticator::new(
            Arc::new(move || records.trust()),
            identity.fingerprint.clone(),
            Arc::new(auth::now_ms),
        ),
        machine: server::Machine {
            public_key: identity.public_key.clone(),
            fingerprint: identity.fingerprint.clone(),
        },
    });
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let tls = RustlsConfig::from_config(certificate.server_config()?);
    println!(
        "Cotta {} on https://{address} (machine {}, certificate {})",
        server::version(),
        identity.fingerprint,
        certificate.fingerprint
    );
    axum_server::bind_rustls(address, tls)
        .serve(server::router(state).into_make_service())
        .await?;
    Ok(())
}
