//! The Cotta daemon, rewritten in Rust (docs/next-generation/daemon.md §6). So far: the machine's identity and its
//! account (registration, heartbeat), and direct connections: the listeners (loopback and the interfaces added with
//! `cotta connect`) and their door (health, sessions for the account's apps).
pub mod auth;
pub mod certificate;
pub mod claude_cli;
pub mod cli_direct;
pub mod cloud;
pub mod control;
pub mod direct;
pub mod env;
pub mod history;
pub mod home;
pub mod identity;
pub mod machine_routes;
pub mod record;
pub mod runtime;
pub mod runtime_routes;
pub mod server;
pub mod service;
pub mod session_routes;
pub mod settings;
pub mod terminal_routes;
pub mod ts_import;
pub mod update;

use std::sync::Arc;

/// The port direct connections use until one is chosen; a development daemon passes another.
pub const DEFAULT_DIRECT_PORT: u16 = direct::DEFAULT_PORT;

/// Serves the Machine API over TLS on loopback and on the configured interfaces until SIGTERM or Ctrl-C. `port` is the
/// one used while the configuration names none. False when another server already runs from this home.
pub async fn serve(home: home::Home, port: u16) -> anyhow::Result<bool> {
    let Some(_lock) = control::acquire(&home)? else {
        return Ok(false);
    };
    let started_at = auth::now_ms();
    let pid = |port| control::PidRecord {
        pid: std::process::id(),
        host: direct::LOOPBACK_HOST.into(),
        port,
        started_at,
    };
    control::write_pid(&home, &pid(None))?;
    let imported = ts_import::run(&home);
    if !imported.is_empty() {
        println!("Imported from the previous daemon: {}.", imported.join(", "));
    }
    let identity = Arc::new(identity::MachineIdentity::load_or_create(&home)?);
    let certificate = certificate::Certificate::load_or_create(&home)?;
    let records = Arc::new(record::RecordReader::new(home.clone()));
    let heartbeat_now = Arc::new(tokio::sync::Notify::new());
    let trust = records.clone();
    let history = Arc::new(history::sessions::History::open(&home, history::sessions::claude_projects_dir())?);
    let settings = Arc::new(settings::Settings::open(home.root.join("settings.json")));
    let runtime = runtime::session::Manager::new(
        runtime::session::Config {
            shim: vec![std::env::current_exe()?.to_string_lossy().into_owned(), "shim".into()],
            socket_dir: runtime::shim::socket_dir(&home.root)?,
            projects_dir: history::sessions::claude_projects_dir(),
            env: env::login_session_environment(env::read_detected(&home).as_ref()),
            claude: None,
            idle_close: runtime::session::IDLE_CLOSE,
            records: Some(home.root.join("runtimes")),
            settings: Some(settings.clone()),
        },
        history.live.clone(),
    );
    let recovered = runtime.recover().await;
    if recovered > 0 {
        println!("Took over {recovered} running session(s).");
    }
    let terminals = Arc::new(runtime::terminal::Terminals::new(
        vec![std::env::current_exe()?.to_string_lossy().into_owned(), "shim".into()],
        runtime::shim::socket_dir(&home.root)?,
        env::login_session_environment(env::read_detected(&home).as_ref()),
        env::user_shell(),
    ));
    let recovered = terminals.recover().await;
    if recovered > 0 {
        println!("Took over {recovered} terminal(s).");
    }
    // Kept until the daemon stops: dropping it stops the watch.
    let _external = runtime::external::watch(
        runtime::external::sessions_dir(&history::sessions::claude_projects_dir()),
        Arc::new({
            let runtime = runtime.clone();
            move || runtime.own_pids()
        }),
        Arc::new({
            let runtime = runtime.clone();
            move |changes| runtime.external_changed(changes)
        }),
    );
    let updater = Arc::new(update::Updater::new(&home.root));
    let state = Arc::new(server::ServerState::new(
        auth::Authenticator::new(
            Arc::new(move || trust.trust()),
            identity.fingerprint.clone(),
            Arc::new(auth::now_ms),
        ),
        server::Machine {
            public_key: identity.public_key.clone(),
            fingerprint: identity.fingerprint.clone(),
        },
        history,
        runtime.clone(),
        settings,
        terminals,
        updater.clone(),
    ));
    println!(
        "Cotta {} (machine {}, certificate {})",
        server::version(),
        identity.fingerprint,
        certificate.fingerprint
    );
    let listener = direct::DirectListener::new(direct::DirectOptions {
        home: home.clone(),
        router: server::router(state),
        tls: certificate.server_config()?,
        certificate_fingerprint: certificate.fingerprint.clone(),
        interfaces: Arc::new(direct::system_interfaces),
        loopback_host: Some(direct::LOOPBACK_HOST.into()),
        default_port: port,
        on_change: Box::new({
            let heartbeat_now = heartbeat_now.clone();
            move || heartbeat_now.notify_one()
        }),
    });
    listener.reconcile().await;
    let Some(loopback) = listener.loopback_url() else {
        anyhow::bail!("Could not listen on loopback; see the lines above.");
    };
    let loopback_port = loopback.rsplit(':').next().and_then(|p| p.parse().ok());
    control::write_pid(&home, &pid(loopback_port))?;
    listener.start();
    tokio::spawn(cloud::run_heartbeat(cloud::HeartbeatInput {
        home: home.clone(),
        identity: identity.clone(),
        records,
        version: server::version().to_owned(),
        addresses: Box::new({
            let listener = listener.clone();
            move || listener.current()
        }),
        updatable: updater.installed(),
        on_requests: Box::new({
            let listener = listener.clone();
            move |requests| {
                if let Some(version) = &requests.update {
                    updater.requested(version, server::version());
                }
                if !requests.remove_listeners.is_empty() {
                    let listener = listener.clone();
                    tokio::spawn(async move { listener.remove_requested(&requests.remove_listeners).await });
                }
            }
        }),
        interval: cloud::HEARTBEAT_INTERVAL,
        now: heartbeat_now,
    }));
    // A clean exit (0) on SIGTERM: `cotta stop` and the service manager stop it so, and launchd does not restart it.
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
    listener.close();
    // Busy sessions run on under their shims, for the next daemon; idle ones close.
    runtime.shutdown().await;
    println!("Cotta stopped.");
    Ok(true)
}
