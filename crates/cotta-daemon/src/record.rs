//! The machine's registration (`identity/machine.json`): which account it is on, and what it needs to admit that
//! account's apps. Written by registration (`cotta register`, another process) and by heartbeats, read on every
//! request: [`RecordReader`] re-reads it only when the file changed.
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::SystemTime;

use cotta_auth::{AccountTrust, GrantKey, GrantRevocation};
use serde::{Deserialize, Serialize};

use crate::home::{Home, write_atomic};

/// The format the TS daemon writes; fields it may lack are optional.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineRecord {
    pub machine_id: String,
    pub cloud_url: String,
    pub registered_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_keys: Option<Vec<GrantKey>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant_revocations: Option<Vec<GrantRevocation>>,
}

impl MachineRecord {
    /// Who may use this machine; `None` while it is on no account, or its cloud has not yet sent the keys: then no app
    /// gets in.
    pub fn trust(&self) -> Option<AccountTrust> {
        let account_id = self.account_id.clone()?;
        let grant_keys = self.grant_keys.clone().filter(|keys| !keys.is_empty())?;
        Some(AccountTrust {
            account_id,
            grant_keys,
            grant_revocations: self.grant_revocations.clone().unwrap_or_default(),
        })
    }
}

pub fn read(home: &Home) -> anyhow::Result<Option<MachineRecord>> {
    match std::fs::read(home.machine_record()) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub fn write(home: &Home, record: &MachineRecord) -> anyhow::Result<()> {
    let mut text = serde_json::to_string_pretty(record)?;
    text.push('\n');
    write_atomic(&home.machine_record(), text.as_bytes(), 0o600)?;
    Ok(())
}

/// What a file looked like when read (its time, size and inode); `None` while it is absent.
type FileKey = Option<(SystemTime, u64, u64)>;

/// The record, re-read only when the file changed.
pub struct RecordReader {
    path: PathBuf,
    home: Home,
    cached: Mutex<Option<(FileKey, Option<MachineRecord>)>>,
}

impl RecordReader {
    pub fn new(home: Home) -> RecordReader {
        RecordReader {
            path: home.machine_record(),
            home,
            cached: Mutex::new(None),
        }
    }

    /// The record now. An unreadable one counts as none: the machine admits no one until it is whole again.
    pub fn current(&self) -> Option<MachineRecord> {
        use std::os::unix::fs::MetadataExt;
        let key = std::fs::metadata(&self.path)
            .ok()
            .map(|m| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), m.ino()));
        let mut cached = self.cached.lock().unwrap();
        if let Some((cached_key, record)) = cached.as_ref()
            && *cached_key == key
        {
            return record.clone();
        }
        let record = if key.is_some() { read(&self.home).ok().flatten() } else { None };
        *cached = Some((key, record.clone()));
        record
    }

    pub fn trust(&self) -> Option<AccountTrust> {
        self.current()?.trust()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_the_ts_daemon_wrote_and_follows_changes() {
        let root = std::env::temp_dir().join(format!("cotta-record-{}", rand::random::<u64>()));
        let home = Home { root: root.clone() };
        std::fs::create_dir_all(home.identity_dir()).unwrap();
        let reader = RecordReader::new(home.clone());
        assert_eq!(reader.current(), None);
        std::fs::write(
            home.machine_record(),
            r#"{ "machineId": "m1", "cloudUrl": "https://cloud", "registeredAtMs": 5 }"#,
        )
        .unwrap();
        let record = reader.current().unwrap();
        assert_eq!(record.machine_id, "m1");
        assert_eq!(reader.trust(), None);
        let trusted = MachineRecord {
            account_id: Some("acct".into()),
            grant_keys: Some(vec![GrantKey {
                kid: "k1".into(),
                public_key: "key".into(),
            }]),
            ..record
        };
        write(&home, &trusted).unwrap();
        assert_eq!(reader.trust().unwrap().account_id, "acct");
        std::fs::remove_file(home.machine_record()).unwrap();
        assert_eq!(reader.current(), None);
        let _ = std::fs::remove_dir_all(root);
    }
}
