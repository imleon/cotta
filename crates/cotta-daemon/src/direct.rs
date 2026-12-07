//! Direct connections (docs/next-generation/machine-lifecycle.md §4): TLS listeners for the account's apps, always on
//! loopback (`127.0.0.1`, for the app on this machine) and on the network interfaces added with
//! `cotta connect --listen`, all on one port with one certificate (apps pin it, whatever address they use). Each
//! interface is followed by name: when its address changes, its listener moves.
//!
//! The configuration is `direct.json` (written by `cotta connect`, another process) and where the listeners are is
//! `direct-status.json` (written by the server, read by `cotta connect` and `cotta listen`). Both have the shapes the
//! TS daemon kept in its settings table, which the switchover release imports.
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum_server::Handle;
use axum_server::tls_rustls::RustlsConfig;
use serde::{Deserialize, Serialize};

use crate::cloud::DirectAddress;
use crate::home::{Home, write_atomic};

pub const DEFAULT_PORT: u16 = 3443;
pub const LOOPBACK_HOST: &str = "127.0.0.1";
const RECONCILE_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Family {
    IPv4,
    IPv6,
}

/// An interface listened on besides loopback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerConfig {
    pub interface: String,
    pub family: Family,
    /// What the user listened on, as typed (an IP or a host name); shown back to them.
    pub address: String,
    /// When it was added: a removal the account asked for earlier does not take it away.
    pub added_at_ms: u64,
}

/// The shared port (none until first chosen) and the interfaces listened on. `port_fixed`: the user chose the port
/// (`--port`); otherwise Cotta chose it, and moves it when another program (another user's Cotta on the same host)
/// holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub port_fixed: bool,
    #[serde(default)]
    pub listeners: Vec<ListenerConfig>,
}

/// Where one listener is, as the server last saw it: `interface` none is loopback.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerStatus {
    pub interface: Option<String>,
    pub url: Option<String>,
    pub error: Option<String>,
    pub added_at_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectStatus {
    pub listeners: Vec<ListenerStatus>,
    pub updated_at_ms: u64,
}

fn config_path(home: &Home) -> std::path::PathBuf {
    home.root.join("direct.json")
}

fn status_path(home: &Home) -> std::path::PathBuf {
    home.root.join("direct-status.json")
}

/// The configuration; an unreadable one counts as none (loopback only), never as an error that stops the server.
pub fn read_config(home: &Home) -> DirectConfig {
    std::fs::read(config_path(home))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn write_config(home: &Home, config: &DirectConfig) -> anyhow::Result<()> {
    std::fs::create_dir_all(&home.root)?;
    write_atomic(&config_path(home), serde_json::to_string_pretty(config)?.as_bytes(), 0o600)?;
    Ok(())
}

/// Adds (or renews) a listener on an interface; renewing makes it newer than any removal asked for before. `port`
/// moves the shared port, `fixed` when the user chose it.
pub fn add_listener(home: &Home, listener: ListenerConfig, port: Option<(u16, bool)>) -> anyhow::Result<DirectConfig> {
    let mut config = read_config(home);
    if let Some((port, fixed)) = port {
        config.port = Some(port);
        config.port_fixed = fixed;
    }
    config
        .listeners
        .retain(|l| !(l.interface == listener.interface && l.family == listener.family));
    config.listeners.push(listener);
    write_config(home, &config)?;
    Ok(config)
}

/// Removes the listeners `remove` picks; returns those removed.
pub fn remove_listeners(home: &Home, remove: impl Fn(&ListenerConfig) -> bool) -> anyhow::Result<Vec<ListenerConfig>> {
    let mut config = read_config(home);
    let (removed, kept): (Vec<_>, Vec<_>) = config.listeners.into_iter().partition(|l| remove(l));
    if !removed.is_empty() {
        config.listeners = kept;
        write_config(home, &config)?;
    }
    Ok(removed)
}

pub fn read_status(home: &Home) -> Option<DirectStatus> {
    serde_json::from_slice(&std::fs::read(status_path(home)).ok()?).ok()
}

/// `https://host:port`, with an IPv6 host in brackets.
pub fn direct_url(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("https://[{host}]:{port}")
    } else {
        format!("https://{host}:{port}")
    }
}

/// One address of a network interface.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetAddress {
    pub interface: String,
    pub ip: IpAddr,
}

pub type Interfaces = Arc<dyn Fn() -> Vec<NetAddress> + Send + Sync>;

/// This machine's interface addresses, as the system lists them.
pub fn system_interfaces() -> Vec<NetAddress> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|i| NetAddress {
            ip: i.ip(),
            interface: i.name,
        })
        .collect()
}

fn family_of(ip: &IpAddr) -> Family {
    if ip.is_ipv4() { Family::IPv4 } else { Family::IPv6 }
}

/// The IPs an address stands for: itself when it is one, otherwise what the name resolves to here.
pub async fn resolve_address(address: &str) -> Vec<IpAddr> {
    let bare = address.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse() {
        return vec![ip];
    }
    let mut ips: Vec<IpAddr> = tokio::net::lookup_host((bare, 0))
        .await
        .map(|found| found.map(|s| s.ip()).collect())
        .unwrap_or_default();
    ips.dedup();
    ips
}

/// The interface of this machine that holds one of `ips`.
pub fn interface_for(ips: &[IpAddr], interfaces: &[NetAddress]) -> Option<NetAddress> {
    interfaces.iter().find(|a| ips.contains(&a.ip)).cloned()
}

/// Every non-loopback address of this machine, for telling the user why theirs is not one of them.
pub fn local_addresses(interfaces: &[NetAddress]) -> Vec<String> {
    interfaces
        .iter()
        .filter(|a| !a.ip.is_loopback())
        .map(|a| a.ip.to_string())
        .collect()
}

/// The interface's current address of the family the user connected over; a link-local IPv6 address would not route.
fn current_address(listener: &ListenerConfig, interfaces: &[NetAddress]) -> Option<IpAddr> {
    interfaces
        .iter()
        .filter(|a| a.interface == listener.interface && family_of(&a.ip) == listener.family)
        .map(|a| a.ip)
        .find(|ip| match ip {
            IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) != 0xfe80,
            IpAddr::V4(_) => true,
        })
}

struct Running {
    host: String,
    port: u16,
    listener: Option<ListenerConfig>,
    handle: Handle,
}

pub struct DirectOptions {
    pub home: Home,
    pub router: Router,
    pub tls: Arc<rustls::ServerConfig>,
    pub certificate_fingerprint: String,
    pub interfaces: Interfaces,
    /// Where the loopback listener is; none for none (tests that listen on loopback as an interface).
    pub loopback_host: Option<String>,
    pub default_port: u16,
    /// Where it listens changed: the heartbeat reports it at once.
    pub on_change: Box<dyn Fn() + Send + Sync>,
}

/// Keeps the listeners in line with the configuration and with each interface's address.
pub struct DirectListener {
    options: DirectOptions,
    running: Mutex<HashMap<String, Running>>,
    /// One reconcile at a time.
    reconciling: tokio::sync::Mutex<()>,
}

const LOOPBACK_KEY: &str = "loopback";

impl DirectListener {
    pub fn new(options: DirectOptions) -> Arc<DirectListener> {
        Arc::new(DirectListener {
            options,
            running: Mutex::new(HashMap::new()),
            reconciling: tokio::sync::Mutex::new(()),
        })
    }

    /// Reconciles now and every few seconds after.
    pub fn start(self: &Arc<Self>) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                this.reconcile().await;
                tokio::time::sleep(RECONCILE_INTERVAL).await;
            }
        });
    }

    /// Where the account's other apps reach it now (loopback left out), with the certificate they pin.
    pub fn current(&self) -> Vec<DirectAddress> {
        let running = self.running.lock().unwrap();
        let mut addresses: Vec<DirectAddress> = running
            .values()
            .filter_map(|r| {
                let listener = r.listener.as_ref()?;
                Some(DirectAddress {
                    url: direct_url(&r.host, r.port),
                    certificate_fingerprint: self.options.certificate_fingerprint.clone(),
                    interface: listener.interface.clone(),
                    added_at_ms: listener.added_at_ms,
                })
            })
            .collect();
        addresses.sort_by(|a, b| a.interface.cmp(&b.interface));
        addresses
    }

    /// The loopback listener's URL, for the app on this machine; none while it does not listen.
    pub fn loopback_url(&self) -> Option<String> {
        let running = self.running.lock().unwrap();
        running.get(LOOPBACK_KEY).map(|r| direct_url(&r.host, r.port))
    }

    /// Stops listening on the interfaces the account asked to, each only if added there at or before the request (a
    /// later `cotta connect` there stands). Returns the interfaces removed.
    pub async fn remove_requested(&self, requests: &[(String, u64)]) -> Vec<String> {
        let removed = remove_listeners(&self.options.home, |l| {
            requests
                .iter()
                .any(|(interface, at)| *interface == l.interface && l.added_at_ms <= *at)
        })
        .unwrap_or_default();
        let mut names: Vec<String> = removed.into_iter().map(|l| l.interface).collect();
        names.dedup();
        if !names.is_empty() {
            println!(
                "Direct connections: stopped listening on {}, as your Cotta account asked.",
                names.join(", ")
            );
            self.reconcile().await;
        }
        names
    }

    /// Stops every listener (the server is going away).
    pub fn close(&self) {
        for (_, running) in self.running.lock().unwrap().drain() {
            running.handle.shutdown();
        }
    }

    fn stop(&self, key: &str) {
        if let Some(running) = self.running.lock().unwrap().remove(key) {
            // An app's open event stream would otherwise keep the old listener alive.
            running.handle.shutdown();
        }
    }

    /// Listens on `host:port` (0 for any free port); the error code when it cannot.
    fn listen(&self, key: &str, host: &str, port: u16, listener: Option<ListenerConfig>) -> Result<(), String> {
        let ip: IpAddr = host.parse().map_err(|_| "invalid_address".to_owned())?;
        let socket = std::net::TcpListener::bind(SocketAddr::new(ip, port)).map_err(|error| match error.kind() {
            std::io::ErrorKind::AddrInUse => "port_in_use".to_owned(),
            std::io::ErrorKind::AddrNotAvailable => "address_not_available".to_owned(),
            _ => error.to_string(),
        })?;
        socket.set_nonblocking(true).map_err(|e| e.to_string())?;
        let actual = socket.local_addr().map_err(|e| e.to_string())?.port();
        let handle = Handle::new();
        let server = axum_server::from_tcp_rustls(socket, RustlsConfig::from_config(self.options.tls.clone()))
            .handle(handle.clone())
            .serve(self.options.router.clone().into_make_service());
        tokio::spawn(async move {
            if let Err(error) = server.await {
                eprintln!("Direct connections: a listener stopped: {error}");
            }
        });
        let name = listener.as_ref().map_or("loopback", |l| l.interface.as_str()).to_owned();
        println!("Direct connections on {} ({name})", direct_url(host, actual));
        self.running.lock().unwrap().insert(
            key.to_owned(),
            Running {
                host: host.to_owned(),
                port: actual,
                listener,
                handle,
            },
        );
        Ok(())
    }

    /// Brings the listeners in line with the configuration, and records where they are.
    pub async fn reconcile(&self) {
        let _one_at_a_time = self.reconciling.lock().await;
        let home = &self.options.home;
        let before = (self.loopback_url(), self.current());
        let mut config = read_config(home);
        let mut statuses = Vec::new();

        // Loopback first: it settles the port (the default, or any free one), and keeps it. A port Cotta chose that
        // another program holds now (another user's Cotta, started first) is moved, and every listener with it; one
        // the user chose stays, failing.
        if let Some(loopback_host) = self.options.loopback_host.clone() {
            let running_port = self.running.lock().unwrap().get(LOOPBACK_KEY).map(|r| r.port);
            let mut error = None;
            if config.port.is_none() || running_port != config.port {
                self.stop(LOOPBACK_KEY);
                let wanted = config.port.unwrap_or(self.options.default_port);
                error = self.listen(LOOPBACK_KEY, &loopback_host, wanted, None).err();
                if error.as_deref() == Some("port_in_use") && !config.port_fixed {
                    error = self.listen(LOOPBACK_KEY, &loopback_host, 0, None).err();
                }
                let chosen = self.running.lock().unwrap().get(LOOPBACK_KEY).map(|r| r.port);
                if let Some(chosen) = chosen
                    && Some(chosen) != config.port
                {
                    if let Some(old) = config.port {
                        println!("Direct connections: port {old} is in use by another program; moved to {chosen}.");
                    }
                    config.port = Some(chosen);
                    let _ = write_config(home, &config);
                }
            }
            statuses.push(ListenerStatus {
                interface: None,
                url: self.loopback_url(),
                error,
                added_at_ms: None,
            });
        }
        let port = config.port.unwrap_or(self.options.default_port);

        let interfaces = (self.options.interfaces)();
        let mut wanted: HashMap<String, (String, ListenerConfig)> = HashMap::new();
        for listener in &config.listeners {
            let key = format!("{}/{:?}", listener.interface, listener.family);
            let Some(ip) = current_address(listener, &interfaces) else {
                statuses.push(ListenerStatus {
                    interface: Some(listener.interface.clone()),
                    url: None,
                    error: Some("interface_has_no_address".into()),
                    added_at_ms: Some(listener.added_at_ms),
                });
                continue;
            };
            // Loopback always listens; an interface whose address is loopback adds nothing.
            if self.options.loopback_host.is_some() && ip.is_loopback() {
                continue;
            }
            wanted.insert(key, (ip.to_string(), listener.clone()));
        }
        let keys: Vec<String> = self.running.lock().unwrap().keys().cloned().collect();
        for key in keys {
            if key == LOOPBACK_KEY {
                continue;
            }
            let keep = {
                let mut running = self.running.lock().unwrap();
                let entry = running.get_mut(&key).unwrap();
                match wanted.get(&key) {
                    Some((host, listener)) if *host == entry.host && entry.port == port => {
                        entry.listener = Some(listener.clone());
                        true
                    }
                    Some(_) => false,
                    None => {
                        let name = entry.listener.as_ref().map_or(key.clone(), |l| l.interface.clone());
                        println!("Direct connections: no longer listening on {name}.");
                        false
                    }
                }
            };
            if !keep {
                self.stop(&key);
            }
        }
        let mut wanted: Vec<_> = wanted.into_iter().collect();
        wanted.sort_by(|a, b| a.0.cmp(&b.0));
        for (key, (host, listener)) in wanted {
            let already = self.running.lock().unwrap().contains_key(&key);
            let error = if already {
                None
            } else {
                self.listen(&key, &host, port, Some(listener.clone())).err()
            };
            if let Some(error) = &error {
                eprintln!(
                    "Direct connections could not listen on {} ({}): {error}",
                    direct_url(&host, port),
                    listener.interface
                );
            }
            let url = self.running.lock().unwrap().get(&key).map(|r| direct_url(&r.host, r.port));
            statuses.push(ListenerStatus {
                interface: Some(listener.interface.clone()),
                url,
                error,
                added_at_ms: Some(listener.added_at_ms),
            });
        }

        if read_status(home).map(|s| s.listeners) != Some(statuses.clone()) {
            let status = DirectStatus {
                listeners: statuses,
                updated_at_ms: crate::auth::now_ms(),
            };
            if let Ok(text) = serde_json::to_string_pretty(&status) {
                let _ = write_atomic(&status_path(home), text.as_bytes(), 0o600);
            }
        }
        if (self.loopback_url(), self.current()) != before {
            (self.options.on_change)();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> Home {
        let root = std::env::temp_dir().join(format!("cotta-direct-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        Home { root }
    }

    fn tls(home: &Home) -> Arc<rustls::ServerConfig> {
        crate::certificate::Certificate::load_or_create(home)
            .unwrap()
            .server_config()
            .unwrap()
    }

    #[test]
    fn reads_the_ts_daemons_shape() {
        let home = home();
        std::fs::write(
            config_path(&home),
            r#"{"port":3443,"listeners":[{"interface":"en0","family":"IPv4","address":"10.0.0.2","addedAtMs":5}]}"#,
        )
        .unwrap();
        let config = read_config(&home);
        assert_eq!(config.port, Some(3443));
        assert!(!config.port_fixed);
        assert_eq!(config.listeners[0].family, Family::IPv4);
        let written = serde_json::to_value(&config).unwrap();
        assert_eq!(written.get("portFixed"), None);
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[tokio::test]
    async fn listens_on_loopback_and_moves_off_a_taken_port() {
        let home = home();
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let taken_port = taken.local_addr().unwrap().port();
        let listener = DirectListener::new(DirectOptions {
            home: home.clone(),
            router: Router::new(),
            tls: tls(&home),
            certificate_fingerprint: "sha256:x".into(),
            interfaces: Arc::new(Vec::new),
            loopback_host: Some(LOOPBACK_HOST.into()),
            default_port: taken_port,
            on_change: Box::new(|| {}),
        });
        listener.reconcile().await;
        let url = listener.loopback_url().unwrap();
        assert_ne!(url, direct_url(LOOPBACK_HOST, taken_port));
        // The port it moved to is kept, for the next start.
        let port = read_config(&home).port.unwrap();
        assert_eq!(url, direct_url(LOOPBACK_HOST, port));
        assert_eq!(read_status(&home).unwrap().listeners[0].url.as_deref(), Some(url.as_str()));
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_ok());
        listener.close();
        let _ = std::fs::remove_dir_all(home.root);
    }

    #[tokio::test]
    async fn follows_the_configured_interfaces_and_the_accounts_removals() {
        let home = home();
        let changes = Arc::new(Mutex::new(0));
        // No loopback listener: the test interface sits on loopback, the only address a test can listen on.
        let listener = DirectListener::new(DirectOptions {
            home: home.clone(),
            router: Router::new(),
            tls: tls(&home),
            certificate_fingerprint: "sha256:x".into(),
            interfaces: Arc::new(|| {
                vec![NetAddress {
                    interface: "test0".into(),
                    ip: "127.0.0.1".parse().unwrap(),
                }]
            }),
            loopback_host: None,
            default_port: 0,
            on_change: Box::new({
                let changes = changes.clone();
                move || *changes.lock().unwrap() += 1
            }),
        });
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let added = ListenerConfig {
            interface: "test0".into(),
            family: Family::IPv4,
            address: "127.0.0.1".into(),
            added_at_ms: 10,
        };
        add_listener(&home, added.clone(), Some((free, true))).unwrap();
        add_listener(
            &home,
            ListenerConfig {
                interface: "gone0".into(),
                ..added.clone()
            },
            None,
        )
        .unwrap();
        listener.reconcile().await;
        let current = listener.current();
        assert_eq!(current.len(), 1);
        assert_eq!(current[0].url, direct_url("127.0.0.1", free));
        assert_eq!(current[0].interface, "test0");
        let status = read_status(&home).unwrap();
        let gone = status.listeners.iter().find(|s| s.interface.as_deref() == Some("gone0")).unwrap();
        assert_eq!(gone.error.as_deref(), Some("interface_has_no_address"));
        assert_eq!(*changes.lock().unwrap(), 1);

        // A removal asked for before the interface was added does not take it away.
        assert!(listener.remove_requested(&[("test0".into(), 9)]).await.is_empty());
        assert_eq!(listener.current().len(), 1);
        assert_eq!(listener.remove_requested(&[("test0".into(), 10)]).await, vec!["test0".to_owned()]);
        assert!(listener.current().is_empty());
        assert_eq!(*changes.lock().unwrap(), 2);
        listener.close();
        let _ = std::fs::remove_dir_all(home.root);
    }
}
