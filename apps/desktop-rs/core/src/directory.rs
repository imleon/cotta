//! The machines this app connects to: This Mac, and the SSH and direct machines the user added (kept in
//! `machines.json`), each with its own connection task; and, when signed in to the user's Cotta account, the account's
//! machines this app hasn't paired yet.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::cloud::{Cloud, CloudMachine, CloudState};
use crate::direct::{DirectOptions, SavedDirect, parse_address, spawn_direct};
use crate::identity::ClientIdentity;
use crate::machine::{MachineHandle, MachineOptions, Via, spawn_machine};
use crate::ssh::{Ssh, valid_destination};
use crate::state::MachineAction;

/// This Mac's id; SSH machines get `ssh-…`, direct ones `direct-…`.
pub const LOCAL_ID: &str = "local";
/// How often the account's machines are read while signed in.
const ACCOUNT_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MachineKind {
    Local,
    Ssh,
    Direct,
}

#[derive(Clone)]
pub struct MachineEntry {
    pub id: String,
    pub kind: MachineKind,
    /// "This Mac", the SSH destination, or a direct machine's name (its address until known).
    pub label: String,
    /// A direct machine's address now (`host` or `host:port`).
    pub address: Option<String>,
    /// The network interface a direct machine listens on, as the account last said.
    pub interface: Option<String>,
    pub handle: MachineHandle,
}

/// A machine on the user's account that this app hasn't paired.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountMachine {
    pub machine_id: String,
    pub name: String,
    /// Where it accepts direct connections (`host:port`), if it does.
    pub address: Option<String>,
    /// The network interface that address is on.
    pub interface: Option<String>,
    pub online: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct SavedSsh {
    id: String,
    destination: String,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    ssh: Vec<SavedSsh>,
    #[serde(default)]
    direct: Vec<SavedDirect>,
    /// The SSH and direct machines seen on the account: one the account no longer has is forgotten here.
    #[serde(default)]
    on_account: Vec<String>,
}

/// What every machine's connection shares.
pub struct Shared {
    pub runtime: tokio::runtime::Handle,
    pub identity: Arc<ClientIdentity>,
    pub data_dir: PathBuf,
    /// The daemon release this app installs on machines; none in development.
    pub release: Option<String>,
    /// How this app is named on machines ("Cotta on <host>").
    pub client_name: String,
    pub open_url: Arc<dyn Fn(String) + Send + Sync>,
}

struct Inner {
    shared: Shared,
    cloud: Arc<Cloud>,
    entries: Mutex<Vec<MachineEntry>>,
    direct: Mutex<HashMap<String, SavedDirect>>,
    /// The account's machines as last read (empty when signed out).
    account_machines: Mutex<Vec<CloudMachine>>,
    /// SSH and direct machines seen on the account, with when the reading that saw them started (those loaded from
    /// disk: when the app started). One missing from a later reading was removed from the account.
    on_account: Mutex<HashMap<String, Instant>>,
    /// Asks for the account's machines to be read now (a machine connected, maybe newly registered).
    refresh: tokio::sync::Notify,
    list: watch::Sender<Vec<MachineEntry>>,
    account: watch::Sender<Vec<AccountMachine>>,
}

#[derive(Clone)]
pub struct Directory(Arc<Inner>);

impl Directory {
    /// Starts This Mac's connection (made by the caller), those of the saved machines, and following the account.
    pub fn start(shared: Shared, cloud: Arc<Cloud>, local: MachineHandle) -> Directory {
        let saved: Saved = std::fs::read(shared.data_dir.join("machines.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let inner = Arc::new(Inner {
            shared,
            cloud,
            entries: Mutex::new(Vec::new()),
            direct: Mutex::new(
                saved
                    .direct
                    .iter()
                    .filter(|d| valid_id(&d.id, "direct-") && parse_address(&d.address()).is_some())
                    .map(|d| (d.id.clone(), d.clone()))
                    .collect(),
            ),
            account_machines: Mutex::new(Vec::new()),
            on_account: Mutex::new(saved.on_account.iter().map(|id| (id.clone(), Instant::now())).collect()),
            refresh: tokio::sync::Notify::new(),
            list: watch::channel(Vec::new()).0,
            account: watch::channel(Vec::new()).0,
        });
        let mut entries = vec![MachineEntry {
            id: LOCAL_ID.to_owned(),
            kind: MachineKind::Local,
            label: "This Mac".to_owned(),
            address: None,
            interface: None,
            handle: local,
        }];
        entries.extend(saved.ssh.iter().filter_map(|m| ssh_entry(&inner, m)));
        let direct: Vec<SavedDirect> = inner.direct.lock().unwrap().values().cloned().collect();
        let mut direct = direct;
        direct.sort_by(|a, b| a.id.cmp(&b.id));
        entries.extend(direct.iter().map(|d| direct_entry(&inner, d)));
        for entry in &entries {
            watch_entry(&inner, entry);
        }
        *inner.entries.lock().unwrap() = entries.clone();
        inner.list.send_replace(entries);
        let directory = Directory(inner);
        directory.follow_account();
        directory
    }

    /// Opens a link in the browser.
    pub fn open_url(&self, url: &str) {
        (self.0.shared.open_url)(url.to_owned());
    }

    pub fn cloud(&self) -> &Arc<Cloud> {
        &self.0.cloud
    }

    /// Whether an SSH or direct machine has been seen on the account (not one still being added).
    pub fn on_account(&self, id: &str) -> bool {
        self.0.on_account.lock().unwrap().contains_key(id)
    }

    pub fn entries(&self) -> Vec<MachineEntry> {
        self.0.entries.lock().unwrap().clone()
    }

    pub fn list(&self) -> watch::Receiver<Vec<MachineEntry>> {
        self.0.list.subscribe()
    }

    pub fn account(&self) -> watch::Receiver<Vec<AccountMachine>> {
        self.0.account.subscribe()
    }

    /// Adds an SSH machine and starts connecting to it; its id (an existing one's, if already added).
    pub fn add_ssh(&self, destination: &str) -> Result<String, String> {
        let destination = destination.trim();
        if !valid_destination(destination) {
            return Err("Enter an SSH host: a ~/.ssh/config alias, user@host, or ssh://user@host:port.".to_owned());
        }
        let mut entries = self.0.entries.lock().unwrap();
        if let Some(existing) = entries.iter().find(|e| e.kind == MachineKind::Ssh && e.label == destination) {
            return Ok(existing.id.clone());
        }
        let id = new_id("ssh-");
        let entry = ssh_entry(
            &self.0,
            &SavedSsh {
                id: id.clone(),
                destination: destination.to_owned(),
            },
        )
        .ok_or_else(|| "Cotta could not set up that machine.".to_owned())?;
        watch_entry(&self.0, &entry);
        entries.push(entry);
        self.0.publish(&entries);
        Ok(id)
    }

    /// Adds a machine reached directly at `host[:port]` and shows the command to run on it.
    pub fn add_direct(&self, address: &str) -> Result<String, String> {
        let (host, port) = parse_address(address)
            .ok_or_else(|| "Enter the address this Mac reaches the machine at: an IP or host name, optionally with :port.".to_owned())?;
        if let Some(existing) = self.0.direct.lock().unwrap().values().find(|d| d.host == host && d.port == port) {
            return Ok(existing.id.clone());
        }
        let id = new_id("direct-");
        let saved = SavedDirect {
            id: id.clone(),
            host,
            port,
            name: None,
            pin: None,
            pending: None,
        };
        self.0.direct.lock().unwrap().insert(id.clone(), saved.clone());
        let entry = direct_entry(&self.0, &saved);
        watch_entry(&self.0, &entry);
        let mut entries = self.0.entries.lock().unwrap();
        entries.push(entry);
        self.0.publish(&entries);
        Ok(id)
    }

    /// Removes an SSH or direct machine from the account (so from every app of it), then forgets it here: its
    /// connection ends and what this app remembered for it goes. One not on the account yet (being added) is only
    /// forgotten. The daemon there keeps running. `done` gets what went wrong.
    pub fn remove(&self, id: &str, done: impl FnOnce(Result<(), String>) + Send + 'static) {
        let fingerprint = {
            let entries = self.0.entries.lock().unwrap();
            match entries.iter().find(|e| e.id == id && e.kind != MachineKind::Local) {
                Some(entry) => self.0.fingerprint(entry),
                None => return,
            }
        };
        let machine_id = fingerprint.and_then(|f| {
            self.0
                .account_machines
                .lock()
                .unwrap()
                .iter()
                .find(|m| m.fingerprint == f)
                .map(|m| m.machine_id.clone())
        });
        let (inner, id) = (self.0.clone(), id.to_owned());
        self.0.shared.runtime.spawn(async move {
            if let Some(machine_id) = machine_id
                && let Err(error) = inner.cloud.remove_machine(&machine_id).await
            {
                return done(Err(error));
            }
            inner.forget(&id);
            inner.refresh.notify_one();
            done(Ok(()));
        });
    }

    /// Removes a machine this app hasn't paired from the account.
    pub fn remove_account_machine(&self, machine_id: &str, done: impl FnOnce(Result<(), String>) + Send + 'static) {
        let (inner, machine_id) = (self.0.clone(), machine_id.to_owned());
        self.0.shared.runtime.spawn(async move {
            let result = inner.cloud.remove_machine(&machine_id).await;
            if result.is_ok() {
                inner.account_machines.lock().unwrap().retain(|m| m.machine_id != machine_id);
                let entries = inner.entries.lock().unwrap();
                inner.publish_account(&entries);
                drop(entries);
                inner.refresh.notify_one();
            }
            done(result);
        });
    }

    pub fn sign_in(&self) {
        let cloud = self.0.cloud.clone();
        self.0.shared.runtime.spawn(async move { cloud.sign_in().await });
    }

    pub fn sign_out(&self) {
        let cloud = self.0.cloud.clone();
        self.0.shared.runtime.spawn(async move { cloud.sign_out().await });
    }

    /// Reads the account's machines now and then while signed in, and at once on signing in.
    fn follow_account(&self) {
        let weak = Arc::downgrade(&self.0);
        let mut state = self.0.cloud.state.subscribe();
        let mut was_signed_in = self.0.cloud.signed_in();
        self.0.shared.runtime.spawn(async move {
            loop {
                let signed_in = matches!(*state.borrow_and_update(), CloudState::SignedIn { .. });
                {
                    let Some(inner) = weak.upgrade() else { return };
                    // Machines connect only while signed in: each takes its next step on signing in or out.
                    if signed_in != was_signed_in {
                        was_signed_in = signed_in;
                        for entry in inner.entries.lock().unwrap().iter() {
                            entry.handle.act(MachineAction::Retry);
                        }
                    }
                    if signed_in {
                        let started = Instant::now();
                        if let Some(machines) = inner.cloud.machines().await {
                            inner.sync(machines, started);
                            let connections = inner.connections();
                            inner.cloud.report_connections(&connections).await;
                        }
                    } else {
                        inner.account_machines.lock().unwrap().clear();
                        let entries = inner.entries.lock().unwrap();
                        inner.publish_account(&entries);
                    }
                }
                let Some(refresh) = weak.upgrade() else { return };
                tokio::select! {
                    changed = state.changed() => if changed.is_err() { return },
                    _ = tokio::time::sleep(ACCOUNT_INTERVAL), if signed_in => {}
                    _ = refresh.refresh.notified(), if signed_in => {}
                }
            }
        });
    }
}

impl Inner {
    fn publish(&self, entries: &[MachineEntry]) {
        let mut direct: Vec<SavedDirect> = self.direct.lock().unwrap().values().cloned().collect();
        direct.sort_by(|a, b| a.id.cmp(&b.id));
        let saved = Saved {
            ssh: entries
                .iter()
                .filter(|e| e.kind == MachineKind::Ssh)
                .map(|e| SavedSsh {
                    id: e.id.clone(),
                    destination: e.label.clone(),
                })
                .collect(),
            direct,
            on_account: {
                let mut ids: Vec<String> = self.on_account.lock().unwrap().keys().cloned().collect();
                ids.sort();
                ids
            },
        };
        if let Err(error) = write_private(
            &self.shared.data_dir.join("machines.json"),
            &serde_json::to_vec_pretty(&saved).unwrap_or_default(),
        ) {
            eprintln!("Cotta could not save its machines: {error}");
        }
        self.list.send_replace(entries.to_vec());
        self.publish_account(entries);
    }

    /// A direct machine's task saved a change (its pin, name, address or code).
    fn direct_saved(&self, saved: SavedDirect) {
        let mut direct = self.direct.lock().unwrap();
        if !direct.contains_key(&saved.id) {
            return;
        }
        direct.insert(saved.id.clone(), saved.clone());
        drop(direct);
        let mut entries = self.entries.lock().unwrap();
        if let Some(entry) = entries.iter_mut().find(|e| e.id == saved.id) {
            entry.label = saved.label();
            entry.address = Some(saved.address());
        }
        self.publish(&entries);
    }

    /// A machine's key, once known: This Mac's and an SSH machine's as first seen, a direct machine's pin.
    fn fingerprint(&self, entry: &MachineEntry) -> Option<String> {
        #[derive(Deserialize)]
        struct Known {
            fingerprint: String,
        }
        match entry.kind {
            MachineKind::Direct => self
                .direct
                .lock()
                .unwrap()
                .get(&entry.id)
                .and_then(|d| d.pin.as_ref())
                .map(|p| p.machine_fingerprint.clone()),
            _ => std::fs::read(self.shared.data_dir.join("machines").join(format!("{}.json", entry.id)))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Known>(&bytes).ok())
                .map(|k| k.fingerprint),
        }
    }

    /// How this app reaches the account's machines now: every machine here that the account has.
    fn connections(&self) -> Vec<crate::cloud::Connection> {
        let entries = self.entries.lock().unwrap().clone();
        let machines = self.account_machines.lock().unwrap().clone();
        entries
            .iter()
            .filter_map(|entry| {
                let fingerprint = self.fingerprint(entry)?;
                let machine = machines.iter().find(|m| m.fingerprint == fingerprint)?;
                Some(crate::cloud::Connection {
                    machine_id: machine.machine_id.clone(),
                    via: match entry.kind {
                        MachineKind::Local => "local",
                        MachineKind::Ssh => "ssh",
                        MachineKind::Direct => "direct",
                    },
                    connected: entry.handle.current().ready(),
                })
            })
            .collect()
    }

    /// Machine keys this app knows.
    fn known_fingerprints(&self, entries: &[MachineEntry]) -> Vec<String> {
        entries.iter().filter_map(|e| self.fingerprint(e)).collect()
    }

    /// Ends an SSH or direct machine's connection and drops what this app remembered for it.
    fn forget(&self, id: &str) {
        let mut entries = self.entries.lock().unwrap();
        let Some(at) = entries.iter().position(|e| e.id == id && e.kind != MachineKind::Local) else {
            return;
        };
        let entry = entries.remove(at);
        entry.handle.act(MachineAction::Close);
        self.direct.lock().unwrap().remove(id);
        self.on_account.lock().unwrap().remove(id);
        let _ = std::fs::remove_file(self.shared.data_dir.join("machines").join(format!("{id}.json")));
        self.publish(&entries);
    }

    /// The account's machines this app hasn't added: not one it knows by key, nor one being paired at its address.
    /// Called with the entries locked (the lock order is entries, then direct).
    fn publish_account(&self, entries: &[MachineEntry]) {
        let known = self.known_fingerprints(entries);
        let pairing: Vec<(String, u16)> = self.direct.lock().unwrap().values().map(|d| (d.host.clone(), d.port)).collect();
        let unpaired = self
            .account_machines
            .lock()
            .unwrap()
            .iter()
            .filter(|m| !known.contains(&m.fingerprint))
            .filter(|m| m.address().is_none_or(|a| !pairing.contains(&a)))
            .map(|m| AccountMachine {
                machine_id: m.machine_id.clone(),
                name: m.name.clone(),
                address: m.address().map(|(host, port)| {
                    if host.contains(':') {
                        format!("[{host}]:{port}")
                    } else {
                        format!("{host}:{port}")
                    }
                }),
                interface: m.direct_interface.clone(),
                online: m.online,
            })
            .collect::<Vec<_>>();
        self.account.send_if_modified(|current| {
            let changed = *current != unpaired;
            *current = unpaired;
            changed
        });
    }

    /// Takes the account's names for paired direct machines, and their addresses for ones not connected now (a
    /// connected machine moves only when it stops answering where it is).
    fn sync(&self, machines: Vec<CloudMachine>, started: Instant) {
        // The machines here the account has are confirmed; those confirmed before this reading began and missing
        // from it were removed from the account (by this app or another) and are forgotten.
        let mut gone = Vec::new();
        {
            let entries = self.entries.lock().unwrap();
            let mut on_account = self.on_account.lock().unwrap();
            for entry in entries.iter().filter(|e| e.kind != MachineKind::Local) {
                let Some(fingerprint) = self.fingerprint(entry) else { continue };
                if machines.iter().any(|m| m.fingerprint == fingerprint) {
                    on_account.insert(entry.id.clone(), started);
                } else if on_account.get(&entry.id).is_some_and(|seen| *seen < started) {
                    gone.push(entry.id.clone());
                }
            }
        }
        for id in gone {
            self.forget(&id);
        }
        let connected: Vec<String> = self
            .entries
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.handle.current().ready())
            .map(|e| e.id.clone())
            .collect();
        let mut moved = Vec::new();
        {
            let mut direct = self.direct.lock().unwrap();
            for saved in direct.values_mut() {
                let Some(pin) = &saved.pin else { continue };
                let Some(record) = machines.iter().find(|m| m.fingerprint == pin.machine_fingerprint) else {
                    continue;
                };
                if saved.name.as_deref() != Some(record.name.as_str()) {
                    saved.name = Some(record.name.clone());
                }
                if !connected.contains(&saved.id)
                    && let Some((host, port)) = crate::cloud::address_for(&machines, &pin.machine_fingerprint, &pin.certificate_fingerprint)
                    && (host != saved.host || port != saved.port)
                {
                    saved.host = host;
                    saved.port = port;
                    moved.push(saved.id.clone());
                }
            }
        }
        *self.account_machines.lock().unwrap() = machines;
        let mut entries = self.entries.lock().unwrap();
        {
            let direct = self.direct.lock().unwrap();
            let machines = self.account_machines.lock().unwrap();
            for entry in entries.iter_mut() {
                if let Some(saved) = direct.get(&entry.id) {
                    entry.label = saved.label();
                    entry.address = Some(saved.address());
                    entry.interface = saved
                        .pin
                        .as_ref()
                        .and_then(|pin| machines.iter().find(|m| m.fingerprint == pin.machine_fingerprint))
                        .and_then(|m| m.direct_interface.clone());
                }
            }
        }
        for entry in entries.iter().filter(|e| moved.contains(&e.id)) {
            entry.handle.act(MachineAction::Retry);
        }
        self.publish(&entries);
    }
}

/// Reads the account again (and reports this app's connections) when the machine connects or disconnects: it may
/// have just been registered to it.
fn watch_entry(inner: &Arc<Inner>, entry: &MachineEntry) {
    let weak = Arc::downgrade(inner);
    let mut state = entry.handle.state.clone();
    inner.shared.runtime.spawn(async move {
        let mut ready = false;
        loop {
            let now = state.borrow_and_update().ready();
            if now != ready {
                let Some(inner) = weak.upgrade() else { return };
                inner.refresh.notify_one();
            }
            ready = now;
            if state.changed().await.is_err() {
                return;
            }
        }
    });
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(rand::random::<[u8; 6]>()))
}

/// Ids name files: only what this app makes.
fn valid_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix)
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)))
}

fn ssh_entry(inner: &Inner, saved: &SavedSsh) -> Option<MachineEntry> {
    let shared = &inner.shared;
    if !valid_id(&saved.id, "ssh-") {
        return None;
    }
    let ssh = Ssh::new(&saved.destination, shared.data_dir.join("known_hosts")).ok()?;
    let handle = spawn_machine(
        &shared.runtime,
        shared.identity.clone(),
        MachineOptions {
            cli: ssh.cli(),
            via: Via::Ssh(ssh),
            label: saved.destination.clone(),
            known_file: shared.data_dir.join("machines").join(format!("{}.json", saved.id)),
            start_args: vec!["service".into(), "install".into()],
            release: shared.release.clone(),
            register_name: None,
            client_name: shared.client_name.clone(),
            open_url: shared.open_url.clone(),
            account: Some(inner.cloud.clone()),
        },
    );
    Some(MachineEntry {
        id: saved.id.clone(),
        kind: MachineKind::Ssh,
        label: saved.destination.clone(),
        address: None,
        interface: None,
        handle,
    })
}

fn direct_entry(inner: &Arc<Inner>, saved: &SavedDirect) -> MachineEntry {
    let id = saved.id.clone();
    let weak: Weak<Inner> = Arc::downgrade(inner);
    let read = {
        let (weak, id) = (weak.clone(), id.clone());
        Arc::new(move || weak.upgrade()?.direct.lock().unwrap().get(&id).cloned())
    };
    let save = {
        let weak = weak.clone();
        Arc::new(move |saved: SavedDirect| {
            if let Some(inner) = weak.upgrade() {
                inner.direct_saved(saved);
            }
        })
    };
    let locate: crate::direct::Locate = Arc::new(move |pin| {
        let weak = weak.clone();
        Box::pin(async move {
            let inner = weak.upgrade()?;
            let machines = inner.cloud.machines().await?;
            crate::cloud::address_for(&machines, &pin.machine_fingerprint, &pin.certificate_fingerprint)
        })
    });
    let handle = spawn_direct(
        &inner.shared.runtime,
        inner.shared.identity.clone(),
        DirectOptions {
            saved: read,
            save,
            locate: Some(locate),
            release: inner.shared.release.clone(),
            client_name: inner.shared.client_name.clone(),
            account: Some(inner.cloud.clone()),
        },
    );
    MachineEntry {
        id,
        kind: MachineKind::Direct,
        label: saved.label(),
        address: Some(saved.address()),
        interface: None,
        handle,
    }
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("tmp");
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temporary)?;
    file.write_all(bytes)?;
    std::fs::rename(temporary, path)
}
