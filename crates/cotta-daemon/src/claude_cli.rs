//! Whether this machine can run Claude Code (the v2 contract's `ClaudeCliStatusV2`): `claude` on the PATH of the
//! environment sessions start with, and the version it prints.
use std::time::Duration;

use serde_json::{Value, json};

/// Lowest Claude Code version Cotta supports; newer ones run, shown as unverified until tested.
pub const MINIMUM_VERSION: &str = "2.0.0";
/// Newest version this daemon was tested with.
pub const VERIFIED_VERSION: &str = "2.1.337";
pub const INSTALL_DOCS_URL: &str = "https://docs.anthropic.com/en/docs/claude-code/setup";
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);

/// `2.1.337 (Claude Code)` → `2.1.337`.
pub fn parse_version(output: &str) -> Option<String> {
    let version = output.trim().strip_suffix("(Claude Code)")?.trim();
    let numeric = version.split(['-', '+']).next()?;
    (numeric.split('.').count() == 3 && numeric.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
        .then(|| version.to_owned())
}

/// Compares `major.minor.patch`, ignoring any prerelease tag.
pub fn compare(left: &str, right: &str) -> std::cmp::Ordering {
    let parts = |v: &str| -> Vec<u64> {
        v.split(['-', '+'])
            .next()
            .unwrap_or_default()
            .split('.')
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    parts(left).cmp(&parts(right))
}

/// The status for `claude` at `path` having printed `output` (empty when it failed); none found when no path.
pub fn classify(probe: Option<(String, String)>) -> Value {
    let Some((path, output)) = probe else {
        return json!({ "state": "not_found", "minimumVersion": MINIMUM_VERSION, "installDocsUrl": INSTALL_DOCS_URL });
    };
    let Some(version) = parse_version(&output) else {
        return json!({ "state": "unrecognized", "path": path, "minimumVersion": MINIMUM_VERSION, "installDocsUrl": INSTALL_DOCS_URL });
    };
    if compare(&version, MINIMUM_VERSION).is_lt() {
        return json!({ "state": "unsupported", "path": path, "version": version, "minimumVersion": MINIMUM_VERSION,
                       "installDocsUrl": INSTALL_DOCS_URL });
    }
    json!({ "state": "ready", "path": path, "version": version, "minimumVersion": MINIMUM_VERSION,
            "verified": compare(&version, VERIFIED_VERSION).is_le() })
}

/// Finds `claude` on `env`'s PATH and asks its version.
pub async fn probe(env: &[(String, String)]) -> Value {
    let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()).unwrap_or_default();
    let Some(claude) = crate::env::find_on_path("claude", path) else {
        return classify(None);
    };
    let run = tokio::process::Command::new(&claude)
        .arg("--version")
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .env("DISABLE_AUTOUPDATER", "1")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = match tokio::time::timeout(VERSION_TIMEOUT, run).await {
        Ok(Ok(output)) if output.status.success() => String::from_utf8_lossy(&output.stdout).into_owned(),
        _ => String::new(),
    };
    classify(Some((claude, output)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_what_claude_says() {
        let status = |output: &str| classify(Some(("/bin/claude".into(), output.into())));
        assert_eq!(parse_version("2.1.337 (Claude Code)\n").as_deref(), Some("2.1.337"));
        assert_eq!(status("2.1.0 (Claude Code)")["verified"], true);
        assert_eq!(status("9.0.0 (Claude Code)")["verified"], false);
        assert_eq!(status("1.9.9 (Claude Code)")["state"], "unsupported");
        assert_eq!(status("")["state"], "unrecognized");
        assert_eq!(classify(None)["state"], "not_found");
        for value in [
            status("2.1.0 (Claude Code)"),
            status("1.0.0 (Claude Code)"),
            status(""),
            classify(None),
        ] {
            serde_json::from_value::<cotta_protocol::ClaudeCliStatusV2>(value).expect("ClaudeCliStatusV2");
        }
    }
}
