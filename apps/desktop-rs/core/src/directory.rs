//! The machines this app connects to: This Mac, the SSH machines the user added (kept in `machines.json`), and while
//! signed in every other machine of the user's Cotta account, reached directly; each with its own connection task.
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::cloud::{Cloud, CloudMachine, CloudState, host_port};
use crate::direct::{DirectOptions, spawn_direct};
use crate::identity::ClientIdentity;
use crate::machine::{MachineHandle, MachineOptions, Via, spawn_machine};
use crate::ssh::{Ssh, valid_destination};
use crate::state::MachineAction;

/// This Mac's id; SSH machines get `ssh-…`, the account's machines reached directly `direct-<machine id>`.
pub const LOCAL_ID: &str = "local";
const DIRECT_PREFIX: &str = "direct-";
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
    /// "This Mac", the SSH destination, or the machine's name on the account.
    pub label: String,
    /// A direct machine's address last connected at (`host:port`).
    pub address: Option<String>,
    /// The network interface that address is on, as the account says.
    pub interface: Option<String>,
    pub handle: MachineHandle,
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
    /// The SSH machines seen on the account: one the account no longer has is forgotten here.
    #[serde(default)]
    on_account: Vec<String>,
    /// The address each of the account's machines was last connected at, by machine id.
    #[serde(default)]
    addresses: BTreeMap<String, String>,
}

/// What every machine's connection shares.
pub struct Shared {
    pub runtime: tokio::runtime::Handle,
    pub identity: Arc<ClientIdentity>,
    pub data_dir: PathBuf,
    /// The daemon release this app installs on machines; none in development.
    pub release: Option<String>,
    pub open_url: Arc<dyn Fn(String) + Send + Sync>,
}

/// Locks are taken in this order: entries, then the others.
struct Inner {
    shared: Shared,
    cloud: Arc<Cloud>,
    entries: Mutex<Vec<MachineEntry>>,
    /// The account's machines as last read (empty when signed out).
    account_machines: Mutex<Vec<CloudMachine>>,
    /// SSH machines seen on the account, with when the reading that saw them started (those loaded from disk: when the
    /// app started). One missing from a later reading was removed from the account.
    on_account: Mutex<HashMap<String, Instant>>,
    addresses: Mutex<BTreeMap<String, String>>,
    /// Asks for the account's machines to be read now (a machine connected, maybe newly registered).
    refresh: tokio::sync::Notify,
    list: watch::Sender<Vec<MachineEntry>>,
}

#[derive(Clone)]
pub struct Directory(Arc<Inner>);

impl Directory {
    /// Starts This Mac's connection (made by the caller), those of the saved SSH machines, and following the account.
    pub fn start(shared: Shared, cloud: Arc<Cloud>, local: MachineHandle) -> Directory {
        let saved: Saved = std::fs::read(shared.data_dir.join("machines.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let inner = Arc::new(Inner {
            shared,
            cloud,
            entries: Mutex::new(Vec::new()),
            account_machines: Mutex::new(Vec::new()),
            on_account: Mutex::new(saved.on_account.iter().map(|id| (id.clone(), Instant::now())).collect()),
            addresses: Mutex::new(saved.addresses),
            refresh: tokio::sync::Notify::new(),
            list: watch::channel(Vec::new()).0,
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

    /// Whether a machine is on the account (an SSH machine being added is not yet).
    pub fn on_account(&self, id: &str) -> bool {
        id.starts_with(DIRECT_PREFIX) || self.0.on_account.lock().unwrap().contains_key(id)
    }

    pub fn entries(&self) -> Vec<MachineEntry> {
        self.0.entries.lock().unwrap().clone()
    }

    pub fn list(&self) -> watch::Receiver<Vec<MachineEntry>> {
        self.0.list.subscribe()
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

    /// Removes a machine other than This Mac from the account (so from every app of it), then forgets it here: its
    /// connection ends. An SSH machine not on the account yet (being added) is only forgotten. The daemon there keeps
    /// running. `done` gets what went wrong.
    pub fn remove(&self, id: &str, done: impl FnOnce(Result<(), String>) + Send + 'static) {
        let machine_id = {
            let entries = self.0.entries.lock().unwrap();
            let Some(entry) = entries.iter().find(|e| e.id == id && e.kind != MachineKind::Local) else {
                return;
            };
            self.0.machine_id(entry)
        };
        let (inner, id) = (self.0.clone(), id.to_owned());
        self.0.shared.runtime.spawn(async move {
            if let Some(machine_id) = &machine_id
                && let Err(error) = inner.cloud.remove_machine(machine_id).await
            {
                return done(Err(error));
            }
            if let Some(machine_id) = &machine_id {
                inner.account_machines.lock().unwrap().retain(|m| &m.machine_id != machine_id);
            }
            inner.forget(&id);
            inner.refresh.notify_one();
            done(Ok(()));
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
                        let mut entries = inner.entries.lock().unwrap();
                        inner.reconcile_direct(&mut entries, &[]);
                        inner.publish(&entries);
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
        let saved = Saved {
            ssh: entries
                .iter()
                .filter(|e| e.kind == MachineKind::Ssh)
                .map(|e| SavedSsh {
                    id: e.id.clone(),
                    destination: e.label.clone(),
                })
                .collect(),
            on_account: {
                let mut ids: Vec<String> = self.on_account.lock().unwrap().keys().cloned().collect();
                ids.sort();
                ids
            },
            addresses: self.addresses.lock().unwrap().clone(),
        };
        if let Err(error) = write_private(
            &self.shared.data_dir.join("machines.json"),
            &serde_json::to_vec_pretty(&saved).unwrap_or_default(),
        ) {
            eprintln!("Cotta could not save its machines: {error}");
        }
        self.list.send_replace(entries.to_vec());
    }

    /// The key of This Mac's or an SSH machine, as first seen.
    fn fingerprint(&self, entry: &MachineEntry) -> Option<String> {
        #[derive(Deserialize)]
        struct Known {
            fingerprint: String,
        }
        if entry.kind == MachineKind::Direct {
            return None;
        }
        std::fs::read(self.shared.data_dir.join("machines").join(format!("{}.json", entry.id)))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Known>(&bytes).ok())
            .map(|k| k.fingerprint)
    }

    /// The account's id for a machine here, once known.
    fn machine_id(&self, entry: &MachineEntry) -> Option<String> {
        if let Some(id) = entry.id.strip_prefix(DIRECT_PREFIX) {
            return Some(id.to_owned());
        }
        let fingerprint = self.fingerprint(entry)?;
        self.account_machines
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.fingerprint == fingerprint)
            .map(|m| m.machine_id.clone())
    }

    /// How this app reaches the account's machines now: every machine here that the account has.
    fn connections(&self) -> Vec<crate::cloud::Connection> {
        let entries = self.entries.lock().unwrap().clone();
        entries
            .iter()
            .filter_map(|entry| {
                Some(crate::cloud::Connection {
                    machine_id: self.machine_id(entry)?,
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

    /// Ends an SSH or direct machine's connection and drops what this app remembered for it.
    fn forget(&self, id: &str) {
        let mut entries = self.entries.lock().unwrap();
        let Some(at) = entries.iter().position(|e| e.id == id && e.kind != MachineKind::Local) else {
            return;
        };
        let entry = entries.remove(at);
        entry.handle.act(MachineAction::Close);
        self.on_account.lock().unwrap().remove(id);
        if let Some(machine_id) = id.strip_prefix(DIRECT_PREFIX) {
            self.addresses.lock().unwrap().remove(machine_id);
        }
        let _ = std::fs::remove_file(self.shared.data_dir.join("machines").join(format!("{id}.json")));
        self.publish(&entries);
    }

    /// A direct machine connected at `url`: kept, and shown.
    fn direct_connected(&self, machine_id: &str, url: String) {
        let mut entries = self.entries.lock().unwrap();
        let interface = self
            .account_machines
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.machine_id == machine_id)
            .and_then(|m| m.addresses.iter().find(|a| a.url.trim_end_matches('/') == url))
            .and_then(|a| a.interface.clone());
        let id = format!("{DIRECT_PREFIX}{machine_id}");
        let Some(entry) = entries.iter_mut().find(|e| e.id == id) else {
            return;
        };
        entry.address = Some(host_port(&url));
        entry.interface = interface;
        self.addresses.lock().unwrap().insert(machine_id.to_owned(), url);
        self.publish(&entries);
    }

    /// Takes a reading of the account's machines: SSH machines it no longer has are forgotten, and every other machine
    /// of it (not This Mac, nor one here over SSH) is reached directly.
    fn sync(self: &Arc<Self>, machines: Vec<CloudMachine>, started: Instant) {
        // The SSH machines the account has are confirmed; those confirmed before this reading began and missing from
        // it were removed from the account (by this app or another) and are forgotten.
        let mut gone = Vec::new();
        {
            let entries = self.entries.lock().unwrap();
            let mut on_account = self.on_account.lock().unwrap();
            for entry in entries.iter().filter(|e| e.kind == MachineKind::Ssh) {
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
        let previous = std::mem::replace(&mut *self.account_machines.lock().unwrap(), machines.clone());
        let mut entries = self.entries.lock().unwrap();
        self.reconcile_direct(&mut entries, &previous);
        self.publish(&entries);
    }

    /// One direct entry per account machine not here otherwise; a machine whose addresses changed is tried again.
    fn reconcile_direct(self: &Arc<Self>, entries: &mut Vec<MachineEntry>, previous: &[CloudMachine]) {
        let machines = self.account_machines.lock().unwrap().clone();
        let known: Vec<String> = entries
            .iter()
            .filter(|e| e.kind != MachineKind::Direct)
            .filter_map(|e| self.fingerprint(e))
            .collect();
        let wanted: Vec<&CloudMachine> = machines.iter().filter(|m| !known.contains(&m.fingerprint)).collect();
        entries.retain(|entry| {
            let keep = entry.kind != MachineKind::Direct
                || wanted
                    .iter()
                    .any(|m| entry.id.strip_prefix(DIRECT_PREFIX) == Some(m.machine_id.as_str()));
            if !keep {
                entry.handle.act(MachineAction::Close);
            }
            keep
        });
        for machine in wanted {
            let id = format!("{DIRECT_PREFIX}{}", machine.machine_id);
            match entries.iter_mut().find(|e| e.id == id) {
                Some(entry) => {
                    entry.label = machine.name.clone();
                    let before = previous.iter().find(|m| m.machine_id == machine.machine_id);
                    let moved = before.is_none_or(|b| b.addresses != machine.addresses || b.online != machine.online);
                    if moved && !entry.handle.current().ready() {
                        entry.handle.act(MachineAction::Retry);
                    }
                }
                None => {
                    let entry = direct_entry(self, machine);
                    watch_entry(self, &entry);
                    entries.push(entry);
                }
            }
        }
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
            open_url: shared.open_url.clone(),
            account: inner.cloud.clone(),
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

fn direct_entry(inner: &Arc<Inner>, machine: &CloudMachine) -> MachineEntry {
    let machine_id = machine.machine_id.clone();
    let record = {
        let (weak, machine_id) = (Arc::downgrade(inner), machine_id.clone());
        Arc::new(move || {
            weak.upgrade()?
                .account_machines
                .lock()
                .unwrap()
                .iter()
                .find(|m| m.machine_id == machine_id)
                .cloned()
        })
    };
    let last_address = {
        let (weak, machine_id) = (Arc::downgrade(inner), machine_id.clone());
        Arc::new(move || weak.upgrade()?.addresses.lock().unwrap().get(&machine_id).cloned())
    };
    let connected_at = {
        let (weak, machine_id) = (Arc::downgrade(inner), machine_id.clone());
        Arc::new(move |url: String| {
            if let Some(inner) = weak.upgrade() {
                inner.direct_connected(&machine_id, url);
            }
        })
    };
    let handle = spawn_direct(
        &inner.shared.runtime,
        inner.shared.identity.clone(),
        DirectOptions {
            record,
            last_address,
            connected_at,
            account: inner.cloud.clone(),
        },
    );
    let address = inner.addresses.lock().unwrap().get(&machine_id).map(|url| host_port(url));
    MachineEntry {
        id: format!("{DIRECT_PREFIX}{machine_id}"),
        kind: MachineKind::Direct,
        label: machine.name.clone(),
        address,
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
