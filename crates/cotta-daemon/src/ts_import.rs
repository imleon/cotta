//! The switch from the TypeScript daemon (docs/next-generation/daemon.md §6.2, decision 3): the machine's identity,
//! certificate and registration carry over as they are; from its state database (`cotta.sqlite`) the first start
//! takes the settings (`settings.json`) and the direct-connection configuration (`direct.json`), once, and leaves the
//! database as it was (the way back to the previous version). Running turns and terminals are not taken over.
//! Remove a release or two after the switch.
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value};

use crate::home::{Home, write_atomic};

const MARKER: &str = "imported-from-ts";
/// The global settings the Rust daemon keeps under the same names.
const SETTINGS: &[&str] = &[
    "timeZone",
    "defaultPermissionMode",
    "defaultModel",
    "defaultEffort",
    "useOneMillionContext",
    "showDebugNav",
    "autoCompactPercent",
    "modelCatalog",
];

fn scope(db: &Connection, scope: &str) -> rusqlite::Result<Map<String, Value>> {
    let mut statement = db.prepare("SELECT key, value_json FROM settings WHERE scope = ?1")?;
    let rows = statement.query_map([scope], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    let mut values = Map::new();
    for (key, json) in rows.flatten() {
        if let Ok(value) = serde_json::from_str(&json) {
            values.insert(key, value);
        }
    }
    Ok(values)
}

/// Writes `values` to `path` unless that file exists already (this daemon's own, which wins).
fn write_new(path: &Path, values: &Map<String, Value>) -> std::io::Result<bool> {
    if values.is_empty() || path.exists() {
        return Ok(false);
    }
    write_atomic(path, &serde_json::to_vec_pretty(values).map_err(std::io::Error::other)?, 0o600)?;
    Ok(true)
}

/// Imports what the TypeScript daemon left in `home`, the first time this daemon starts there. What it imported.
pub fn run(home: &Home) -> Vec<&'static str> {
    let database = home.root.join("cotta.sqlite");
    let marker = home.root.join(MARKER);
    if marker.exists() || !database.exists() {
        return Vec::new();
    }
    let mut imported = Vec::new();
    match import(home, &database, &mut imported) {
        Ok(()) => {
            let _ = write_atomic(&marker, b"", 0o600);
        }
        // Tried again at the next start.
        Err(failure) => eprintln!("Importing from {}: {failure}", database.display()),
    }
    imported
}

fn import(home: &Home, database: &Path, imported: &mut Vec<&'static str>) -> anyhow::Result<()> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    let mut settings = scope(&db, "global")?;
    settings.retain(|key, _| SETTINGS.contains(&key.as_str()));
    if write_new(&home.root.join("settings.json"), &settings)? {
        imported.push("settings");
    }
    // Same shape as `direct::DirectConfig`; anything else (a setup from before several interfaces) is left out.
    let mut direct = scope(&db, "direct")?;
    direct.retain(|key, _| ["port", "portFixed", "listeners"].contains(&key.as_str()));
    if serde_json::from_value::<crate::direct::DirectConfig>(Value::Object(direct.clone())).is_ok()
        && direct.contains_key("listeners")
        && write_new(&home.root.join("direct.json"), &direct)?
    {
        imported.push("direct connections");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn takes_the_settings_and_listeners_once() {
        let root = std::env::temp_dir().join(format!("cotta-import-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        let home = Home { root: root.clone() };
        let db = Connection::open(root.join("cotta.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
               updated_at_ms INTEGER NOT NULL, PRIMARY KEY (scope, key));",
        )
        .unwrap();
        let listener = json!({ "interface": "en0", "family": "IPv4", "address": "192.168.1.2", "addedAtMs": 5 });
        for (scope, key, value) in [
            ("global", "defaultModel", json!("opus")),
            ("global", "defaultEffort", json!("high")),
            ("global", "somethingRetired", json!(true)),
            ("direct", "port", json!(3443)),
            ("direct", "listeners", json!([listener])),
            ("direct-status", "listeners", json!([])),
        ] {
            db.execute("INSERT INTO settings VALUES (?1, ?2, ?3, 0)", (scope, key, value.to_string()))
                .unwrap();
        }
        drop(db);

        assert_eq!(run(&home), vec!["settings", "direct connections"]);
        let read = |name: &str| serde_json::from_slice::<Value>(&std::fs::read(root.join(name)).unwrap()).unwrap();
        assert_eq!(read("settings.json"), json!({ "defaultModel": "opus", "defaultEffort": "high" }));
        assert_eq!(read("direct.json"), json!({ "port": 3443, "listeners": [listener] }));
        let config = crate::direct::read_config(&home);
        assert_eq!(config.port, Some(3443));
        assert_eq!(config.listeners.len(), 1);

        // Once only: later changes stay this daemon's.
        std::fs::write(root.join("settings.json"), "{}").unwrap();
        assert!(run(&home).is_empty());
        assert_eq!(read("settings.json"), json!({}));
        let _ = std::fs::remove_dir_all(root);
    }
}
