//! The machine's settings (`GET`/`PATCH /api/v2/machine/settings`), kept in `<home>/settings.json`: the defaults a
//! session's turns run with when it chose none, the time zone, the context threshold for compacting, and the model
//! catalog Claude Code last reported. Shaped as the v2 contract's `SettingsV2`.
use std::path::PathBuf;
use std::sync::Mutex;

use cotta_protocol::sessions::TurnOptions;
use serde_json::{Map, Value, json};

const PERMISSION_MODES: &[&str] = &["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];
const EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

pub struct Settings {
    path: PathBuf,
    stored: Mutex<Map<String, Value>>,
}

/// The machine's IANA time zone, from `TZ` or the `/etc/localtime` link; UTC when neither says.
fn system_time_zone() -> String {
    if let Ok(tz) = std::env::var("TZ")
        && !tz.is_empty()
        && !tz.starts_with(':')
    {
        return tz;
    }
    std::fs::read_link("/etc/localtime")
        .ok()
        .and_then(|target| {
            let target = target.to_string_lossy().into_owned();
            target.split_once("zoneinfo/").map(|(_, zone)| zone.to_owned())
        })
        .unwrap_or_else(|| "UTC".into())
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidUpdate;

impl Settings {
    /// The settings at `path`; none stored yet means every default.
    pub fn open(path: PathBuf) -> Settings {
        let stored = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Map<String, Value>>(&b).ok())
            .unwrap_or_default();
        Settings {
            path,
            stored: Mutex::new(stored),
        }
    }

    /// Every setting, the defaults filled in.
    pub fn read(&self) -> Value {
        let stored = self.stored.lock().unwrap();
        let get = |key: &str| stored.get(key).cloned();
        let mut settings = json!({
            "timeZone": get("timeZone").unwrap_or_else(|| json!(system_time_zone())),
            "defaultPermissionMode": get("defaultPermissionMode").unwrap_or_else(|| json!("default")),
            "defaultModel": get("defaultModel").unwrap_or_else(|| json!("default")),
            "defaultEffort": get("defaultEffort").unwrap_or_else(|| json!("medium")),
            "useOneMillionContext": get("useOneMillionContext").unwrap_or(json!(true)),
            "showDebugNav": get("showDebugNav").unwrap_or(json!(false)),
        });
        for key in ["modelCatalog", "autoCompactPercent"] {
            if let Some(value) = get(key).filter(|v| !v.is_null()) {
                settings[key] = value;
            }
        }
        settings
    }

    fn save(&self, stored: &Map<String, Value>) {
        let written = serde_json::to_vec_pretty(stored)
            .map_err(std::io::Error::other)
            .and_then(|bytes| crate::home::write_atomic(&self.path, &bytes, 0o600));
        if let Err(failure) = written {
            eprintln!("Saving the settings to {}: {failure}", self.path.display());
        }
    }

    /// Applies a partial update (the v2 contract's `AppSettingsUpdate`): only the settings it names change; a null
    /// clears a nullable one (`autoCompactPercent` back to Claude Code's own threshold). The default model and effort
    /// change together.
    pub fn update(&self, update: &Value) -> Result<Value, InvalidUpdate> {
        let Some(update) = update.as_object() else {
            return Err(InvalidUpdate);
        };
        let one_of = |value: &Value, allowed: &[&str]| value.as_str().is_some_and(|v| allowed.contains(&v));
        for (key, value) in update {
            let valid = match key.as_str() {
                "timeZone" => value.as_str().is_some_and(|v| !v.is_empty()),
                "defaultPermissionMode" => one_of(value, PERMISSION_MODES),
                "defaultModel" => value.is_null() || value.as_str().is_some_and(|v| !v.is_empty()),
                "defaultEffort" => value.is_null() || one_of(value, EFFORT_LEVELS),
                "useOneMillionContext" | "showDebugNav" => value.is_boolean(),
                "autoCompactPercent" => value.is_null() || value.as_u64().is_some_and(|v| (1..=100).contains(&v)),
                _ => false,
            };
            if !valid {
                return Err(InvalidUpdate);
            }
        }
        if update.contains_key("defaultModel") != update.contains_key("defaultEffort") {
            return Err(InvalidUpdate);
        }
        {
            let mut stored = self.stored.lock().unwrap();
            for (key, value) in update {
                if key == "autoCompactPercent" && value.is_null() {
                    stored.remove(key);
                } else {
                    stored.insert(key.clone(), value.clone());
                }
            }
            self.save(&stored);
        }
        Ok(self.read())
    }

    /// Keeps the model catalog Claude Code reported (its `initialize` answer's `models`), when it changed.
    pub fn set_models(&self, models: &Value) {
        if !models.is_array() {
            return;
        }
        let mut stored = self.stored.lock().unwrap();
        if stored.get("modelCatalog").is_some_and(|c| c["models"] == *models) {
            return;
        }
        let mut catalog = stored
            .get("modelCatalog")
            .cloned()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        catalog["models"] = models.clone();
        stored.insert("modelCatalog".into(), catalog);
        self.save(&stored);
    }

    /// The catalog last reported; none before any Claude Code has run.
    pub fn models(&self) -> Option<Value> {
        self.stored.lock().unwrap().get("modelCatalog").cloned()
    }

    /// The options a session's turns run with when it chose none: the default mode, model and effort. The `default`
    /// model is Claude Code's own choice, so no model (and no effort) is passed for it.
    pub fn turn_defaults(&self) -> TurnOptions {
        let settings = self.read();
        let model = settings["defaultModel"].as_str().filter(|m| *m != "default").map(str::to_owned);
        TurnOptions {
            permission_mode: settings["defaultPermissionMode"].as_str().map(str::to_owned),
            effort: model.as_ref().and(settings["defaultEffort"].as_str().map(str::to_owned)),
            model,
        }
    }

    /// `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` for Claude Code, when a threshold is set.
    pub fn auto_compact(&self) -> Option<u64> {
        self.read()["autoCompactPercent"].as_u64()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_updates_and_the_contracts_shape() {
        let path = std::env::temp_dir().join(format!("cotta-settings-{}.json", rand::random::<u64>()));
        let settings = Settings::open(path.clone());
        let read = settings.read();
        assert_eq!(read["defaultPermissionMode"], "default");
        assert_eq!(read["defaultEffort"], "medium");
        assert!(read.get("autoCompactPercent").is_none());
        serde_json::from_value::<cotta_protocol::SettingsV2>(read).expect("SettingsV2");
        assert_eq!(settings.turn_defaults().model, None);

        assert_eq!(settings.update(&json!({ "defaultModel": "opus" })), Err(InvalidUpdate));
        assert_eq!(settings.update(&json!({ "autoCompactPercent": 0 })), Err(InvalidUpdate));
        assert_eq!(settings.update(&json!({ "nope": 1 })), Err(InvalidUpdate));
        let updated = settings
            .update(&json!({ "defaultModel": "opus", "defaultEffort": "high", "autoCompactPercent": 70 }))
            .unwrap();
        assert_eq!(updated["autoCompactPercent"], 70);
        settings.set_models(&json!([{ "value": "opus", "displayName": "Opus", "description": "" }]));

        // Kept across restarts.
        let reopened = Settings::open(path.clone());
        assert_eq!(reopened.auto_compact(), Some(70));
        assert_eq!(reopened.turn_defaults().effort.as_deref(), Some("high"));
        assert_eq!(reopened.models().unwrap()["models"][0]["value"], "opus");
        serde_json::from_value::<cotta_protocol::SettingsV2>(reopened.read()).expect("SettingsV2");
        reopened.update(&json!({ "autoCompactPercent": null })).unwrap();
        assert_eq!(reopened.auto_compact(), None);
        let _ = std::fs::remove_file(path);
    }
}
