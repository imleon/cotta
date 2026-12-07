//! The Cotta daemon, rewritten in Rust (docs/next-generation/daemon.md §6). So far: the machine's identity and its
//! account (registration, heartbeat), and the direct listener's door (health, sessions for the account's apps).
pub mod auth;
pub mod certificate;
pub mod cloud;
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
    let identity = Arc::new(identity::MachineIdentity::load_or_create(&home)?);
    let certificate = certificate::Certificate::load_or_create(&home)?;
    let records = Arc::new(record::RecordReader::new(home.clone()));
    tokio::spawn(cloud::run_heartbeat(cloud::HeartbeatInput {
        home: home.clone(),
        identity: identity.clone(),
        records: records.clone(),
        version: server::version().to_owned(),
        // Loopback is never reported; the interfaces come with multi-interface listening.
        addresses: Box::new(Vec::new),
        updatable: false,
        on_requests: Box::new(|_| {}),
        interval: cloud::HEARTBEAT_INTERVAL,
    }));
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
