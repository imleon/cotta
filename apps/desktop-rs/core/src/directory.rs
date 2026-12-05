//! The machines this app connects to: This Mac, and the SSH machines the user added (kept in `machines.json`). Each
//! has its own connection task.
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::identity::ClientIdentity;
use crate::machine::{MachineHandle, MachineOptions, Via, spawn_machine};
use crate::ssh::{Ssh, valid_destination};
use crate::state::MachineAction;

/// This Mac's id; SSH machines get `ssh-…`.
pub const LOCAL_ID: &str = "local";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MachineKind {
    Local,
    Ssh,
}

#[derive(Clone)]
pub struct MachineEntry {
    pub id: String,
    pub kind: MachineKind,
    /// "This Mac", or the SSH destination.
    pub label: String,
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

pub struct Directory {
    shared: Shared,
    entries: Mutex<Vec<MachineEntry>>,
    /// The list, for the app to follow.
    pub list: watch::Sender<Vec<MachineEntry>>,
}

impl Directory {
    /// Starts This Mac's connection (made by the caller) and those of the saved SSH machines.
    pub fn start(shared: Shared, local: MachineHandle) -> Directory {
        let mut entries = vec![MachineEntry {
            id: LOCAL_ID.to_owned(),
            kind: MachineKind::Local,
            label: "This Mac".to_owned(),
            handle: local,
        }];
        let saved: Saved = std::fs::read(shared.data_dir.join("machines.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        for machine in saved.ssh {
            if let Some(entry) = ssh_entry(&shared, &machine) {
                entries.push(entry);
            }
        }
        let (list, _) = watch::channel(entries.clone());
        Directory {
            shared,
            entries: Mutex::new(entries),
            list,
        }
    }

    pub fn entries(&self) -> Vec<MachineEntry> {
        self.entries.lock().unwrap().clone()
    }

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
        };
        if let Err(error) = write_private(
            &self.shared.data_dir.join("machines.json"),
            &serde_json::to_vec_pretty(&saved).unwrap_or_default(),
        ) {
            eprintln!("Cotta could not save its machines: {error}");
        }
        self.list.send_replace(entries.to_vec());
    }

    /// Adds an SSH machine and starts connecting to it; its id (an existing one's, if already added).
    pub fn add_ssh(&self, destination: &str) -> Result<String, String> {
        let destination = destination.trim();
        if !valid_destination(destination) {
            return Err("Enter an SSH host: a ~/.ssh/config alias, user@host, or ssh://user@host:port.".to_owned());
        }
        let mut entries = self.entries.lock().unwrap();
        if let Some(existing) = entries.iter().find(|e| e.kind == MachineKind::Ssh && e.label == destination) {
            return Ok(existing.id.clone());
        }
        let id = format!("ssh-{}", URL_SAFE_NO_PAD.encode(rand::random::<[u8; 6]>()));
        let entry = ssh_entry(
            &self.shared,
            &SavedSsh {
                id: id.clone(),
                destination: destination.to_owned(),
            },
        )
        .ok_or_else(|| "Cotta could not set up that machine.".to_owned())?;
        entries.push(entry);
        self.publish(&entries);
        Ok(id)
    }

    /// Forgets an SSH machine: ends its connection and drops the key this app remembered for it. The daemon there
    /// keeps running, and keeps trusting this app until revoked there.
    pub fn remove(&self, id: &str) {
        let mut entries = self.entries.lock().unwrap();
        let Some(at) = entries.iter().position(|e| e.id == id && e.kind != MachineKind::Local) else {
            return;
        };
        let entry = entries.remove(at);
        entry.handle.act(MachineAction::Close);
        let _ = std::fs::remove_file(self.shared.data_dir.join("machines").join(format!("{id}.json")));
        self.publish(&entries);
    }
}

fn ssh_entry(shared: &Shared, saved: &SavedSsh) -> Option<MachineEntry> {
    // Ids name files: only what this app makes.
    if !saved.id.starts_with("ssh-") || !saved.id[4..].chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)) {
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
        },
    );
    Some(MachineEntry {
        id: saved.id.clone(),
        kind: MachineKind::Ssh,
        label: saved.destination.clone(),
        handle,
    })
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
