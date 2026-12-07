//! `cotta connect` and `cotta listen`: where the account's apps reach this machine. They change `direct.json`; the
//! running server picks it up within seconds (see [`crate::direct`]). The wording is the TS daemon's: the app shows the
//! last line of `cotta connect --listen` when it fails.
use std::time::Duration;

use crate::direct::{self, ListenerConfig};
use crate::home::Home;

const LISTEN_WAIT: Duration = Duration::from_secs(30);

pub const CONNECT_HELP: &str = "Usage: cotta connect --listen <address> [--port <port>]
       cotta connect --remove <address or interface>

Lets the Cotta apps of this machine's account reach it directly. --listen adds the network interface that holds
<address> (the address the apps connect to, an IP or host name); the server listens there with TLS and follows the
interface when its IP changes. Run it once for each network your apps come from. It always listens on loopback
(127.0.0.1) for the app on this machine. All listeners share one port (--port changes it, for all of them).
--remove stops listening on an interface; so can your Cotta account, from the console.
Any app signed in to the account can use this machine; none can while it is on no account (cotta register).";

/// Whether the server answers on its loopback listener, as it last reported it.
pub fn server_running(home: &Home) -> bool {
    let Some(url) = direct::read_status(home)
        .and_then(|s| s.listeners.into_iter().find(|l| l.interface.is_none()))
        .and_then(|l| l.url)
    else {
        return false;
    };
    let Some(port) = url.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) else {
        return false;
    };
    std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500)).is_ok()
}

/// Whether `port` on `ip` is free to listen on (asked of the system, not guessed).
fn port_free(ip: std::net::IpAddr, port: u16) -> bool {
    std::net::TcpListener::bind((ip, port)).is_ok()
}

/// A port the system hands out free on `ip` that is also free on loopback (all of Cotta's listeners share one).
fn free_port_on(ip: std::net::IpAddr) -> Option<u16> {
    (0..10).find_map(|_| {
        let port = std::net::TcpListener::bind((ip, 0)).ok()?.local_addr().ok()?.port();
        port_free([127, 0, 0, 1].into(), port).then_some(port)
    })
}

fn listener_url(home: &Home, interface: &str) -> (Option<String>, Option<String>) {
    direct::read_status(home)
        .and_then(|s| s.listeners.into_iter().find(|l| l.interface.as_deref() == Some(interface)))
        .map_or((None, None), |l| (l.url, l.error))
}

/// `cotta connect --listen`: adds the interface behind the address; waits until the running server listens there.
pub async fn connect(home: &Home, listen: &str, port: Option<u16>) -> anyhow::Result<i32> {
    let ips = direct::resolve_address(listen).await;
    let interfaces = direct::system_interfaces();
    let Some(found) = direct::interface_for(&ips, &interfaces) else {
        let resolved = if !ips.is_empty() && ips[0].to_string() != listen {
            format!(
                " (it resolves to {})",
                ips.iter().map(|ip| ip.to_string()).collect::<Vec<_>>().join(", ")
            )
        } else {
            String::new()
        };
        eprintln!("{listen} is not an address of this machine{resolved}.");
        let local = direct::local_addresses(&interfaces);
        let local = if local.is_empty() { "none".to_owned() } else { local.join(", ") };
        eprintln!("This machine's addresses: {local}. Run the command on the machine the apps connect to, with the address they use.");
        return Ok(1);
    };
    if found.ip.is_loopback() {
        println!(
            "Cotta always listens on loopback ({}) for the app on this machine; nothing to add.",
            direct::LOOPBACK_HOST
        );
        return Ok(0);
    }
    let config = direct::read_config(home);
    let mut chosen = port.or(config.port).unwrap_or(direct::DEFAULT_PORT);
    let host = found.ip.to_string();
    // The server may already listen there (running the command again); otherwise the port must be free there. One
    // Cotta chose (another user's Cotta on this host may hold it) moves to a free one, and every listener with it.
    let mut moved = false;
    if listener_url(home, &found.interface).0 != Some(direct::direct_url(&host, chosen)) && !port_free(found.ip, chosen) {
        let free = if port.is_none() && !config.port_fixed {
            free_port_on(found.ip)
        } else {
            None
        };
        let Some(free) = free else {
            eprintln!(
                "Port {chosen} on {host} is in use by another program. All of Cotta's listeners share one port: choose another with --port."
            );
            return Ok(1);
        };
        println!("Port {chosen} on {host} is in use by another program (another user's Cotta?); Cotta moves to port {free}.");
        chosen = free;
        moved = true;
    }
    let url = direct::direct_url(&host, chosen);
    let certificate = crate::certificate::Certificate::load_or_create(home)?;
    let family = if found.ip.is_ipv4() {
        direct::Family::IPv4
    } else {
        direct::Family::IPv6
    };
    let new_port = match (port, moved) {
        (Some(port), _) => Some((port, true)),
        (None, true) => Some((chosen, false)),
        (None, false) => None,
    };
    direct::add_listener(
        home,
        ListenerConfig {
            interface: found.interface.clone(),
            family,
            address: listen.to_owned(),
            added_at_ms: crate::auth::now_ms(),
        },
        new_port,
    )?;
    if crate::record::read(home)?.is_none() {
        println!("This machine is not on a Cotta account yet: run `cotta register`, then the apps of that account can use it.");
    }

    // Just after `service install` (the install command) the server may still be starting.
    let deadline = tokio::time::Instant::now() + LISTEN_WAIT;
    while !server_running(home) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    if !server_running(home) {
        println!(
            "Direct connections are set to {url} (interface {}); they start with the Cotta server.",
            found.interface
        );
        println!("The server is not running: start it with `cotta service install` (or `cotta start`).");
        return Ok(1);
    }
    let deadline = tokio::time::Instant::now() + LISTEN_WAIT;
    while listener_url(home, &found.interface).0.as_deref() != Some(url.as_str()) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let (listening, error) = listener_url(home, &found.interface);
    if listening.as_deref() != Some(url.as_str()) {
        let error = error.map(|e| format!(" ({e})")).unwrap_or_default();
        eprintln!("The server did not start listening on {url}{error}. Its log: `cotta service status`.");
        return Ok(1);
    }
    println!("Direct connections on {url} (interface {}).", found.interface);
    println!("Certificate {}", certificate.fingerprint);
    Ok(0)
}

/// `cotta connect --remove`: stops listening on an interface, named or by an address on it (or the one typed for it).
pub async fn remove(home: &Home, target: &str) -> anyhow::Result<i32> {
    let found = direct::interface_for(&direct::resolve_address(target).await, &direct::system_interfaces());
    let removed = direct::remove_listeners(home, |l| {
        l.interface == target || l.address == target || found.as_ref().is_some_and(|f| f.interface == l.interface)
    })?;
    if removed.is_empty() {
        eprintln!("Cotta does not listen on {target}. `cotta listen` shows where it does.");
        return Ok(1);
    }
    let mut names: Vec<String> = removed.into_iter().map(|l| l.interface).collect();
    names.dedup();
    println!(
        "No longer listening on {} (the running server stops within seconds).",
        names.join(", ")
    );
    Ok(0)
}

/// `cotta listen [status]`: where direct connections listen.
pub fn listen_status(home: &Home) -> anyhow::Result<i32> {
    let config = direct::read_config(home);
    let statuses = direct::read_status(home).map(|s| s.listeners).unwrap_or_default();
    let line = |name: Option<&str>, typed: Option<&str>| {
        let status = statuses.iter().find(|s| s.interface.as_deref() == name);
        let place = match status {
            Some(s) if s.url.is_some() => s.url.clone().unwrap_or_default(),
            Some(s) if s.error.is_some() => format!("not listening: {}", s.error.clone().unwrap_or_default()),
            _ => "not listening (is the server running?)".to_owned(),
        };
        let typed = typed.map(|t| format!(" ({t})")).unwrap_or_default();
        format!("  {}{typed}: {place}", name.unwrap_or("loopback"))
    };
    println!("Direct connections, port {}:", config.port.unwrap_or(direct::DEFAULT_PORT));
    println!("{}", line(None, None));
    for listener in &config.listeners {
        println!("{}", line(Some(&listener.interface), Some(&listener.address)));
    }
    if config.listeners.is_empty() {
        println!("  No network interfaces: add one with `cotta connect --listen <address>`.");
    }
    println!(
        "Certificate: {}",
        crate::certificate::Certificate::load_or_create(home)?.fingerprint
    );
    Ok(0)
}

/// `cotta listen off`: stops listening on every interface but loopback.
pub fn listen_off(home: &Home) -> anyhow::Result<i32> {
    let mut config = direct::read_config(home);
    config.listeners.clear();
    direct::write_config(home, &config)?;
    println!("Direct connections now listen on loopback only (the running server stops the others within seconds).");
    Ok(0)
}
