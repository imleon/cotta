//! Where this app keeps its data. A development build keeps its own (its own key, its own pairings), so it never
//! takes over what the installed app paired.
use std::path::PathBuf;

/// The bundle id; also names the data folder and the Keychain item. Electron kept its data in `Cotta`: this app
/// starts clean beside it.
pub const BUNDLE_ID: &str = "io.github.imleon.cotta.desktop";

pub fn development() -> bool {
    cfg!(debug_assertions) || std::env::var_os("COTTA_DESKTOP_DEV").is_some()
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// `~/Library/Application Support/io.github.imleon.cotta.desktop` (`….dev` for a development build), or
/// `COTTA_DESKTOP_DATA`.
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("COTTA_DESKTOP_DATA") {
        return PathBuf::from(dir);
    }
    let name = if development() {
        format!("{BUNDLE_ID}.dev")
    } else {
        BUNDLE_ID.to_owned()
    };
    home().join("Library/Application Support").join(name)
}

/// The installed daemon's `cotta` command, as install.sh lays it out.
pub fn installed_cli() -> PathBuf {
    home().join(".cotta/current/bin/cotta")
}
