//! Which daemons this app works with, defined here only (docs/next-generation/machine-lifecycle.md §5), and the
//! public health that tells: `GET /api/v2/machine/health`, unauthenticated, at least `version` and `apiVersions`.
use std::time::Duration;

use futures_util::future::{BoxFuture, FutureExt};
use serde::Deserialize;

use crate::client::ClientError;
use crate::state::compare_versions;

/// The Machine API this app speaks.
pub const API_VERSION: u32 = 2;
/// The first daemon this app can open a session with: Machine API v2 and the account's access grants (which came
/// without a version of their own; a daemon before them reports no direct listener in `cotta status`). An older one is
/// reinstalled: it has no session to ask it to update through.
pub const MIN_DAEMON: &str = "0.2.0-alpha.22";

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// The daemon's public health.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub api_versions: Vec<u32>,
}

/// How a daemon fits this app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fit {
    /// Usable; `update_to`: older than this app's release, so updated to it (the daemon follows the app).
    Usable { update_to: Option<String> },
    /// Older than this app can open a session with.
    DaemonTooOld,
    /// Speaks only a newer Machine API than this app.
    AppTooOld,
}

/// Where `health` puts the daemon, for this app at `release` (none in development: nothing is updated).
pub fn fit(health: &Health, release: Option<&str>) -> Fit {
    if !health.api_versions.contains(&API_VERSION) {
        return if health.api_versions.iter().any(|v| *v > API_VERSION) {
            Fit::AppTooOld
        } else {
            Fit::DaemonTooOld
        };
    }
    let Some(version) = health.version.as_deref() else {
        return Fit::Usable { update_to: None };
    };
    if compare_versions(version, MIN_DAEMON).is_lt() {
        return Fit::DaemonTooOld;
    }
    Fit::Usable {
        update_to: release
            .filter(|release| compare_versions(version, release).is_lt())
            .map(str::to_owned),
    }
}

/// An address whose health answered, with the client that reached it.
pub struct Reached {
    pub url: String,
    pub http: reqwest::Client,
    pub health: Health,
}

/// Reaches `url`'s health with `http` (pinned to the machine's certificate, so an answer is the machine's). A daemon
/// too old for the v2 health answers 404: read as one without Machine API v2.
pub fn probe(url: String, http: reqwest::Client) -> BoxFuture<'static, Result<Reached, ClientError>> {
    async move {
        let response = http
            .get(format!("{url}/api/v2/machine/health"))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await?;
        let health = match response.status().as_u16() {
            200..=299 => response.json().await?,
            404 => Health::default(),
            _ => return Err(ClientError::Transport(format!("answered {}", response.status()))),
        };
        Ok(Reached { url, http, health })
    }
    .boxed()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(version: &str, api: &[u32]) -> Health {
        Health {
            version: Some(version.to_owned()),
            api_versions: api.to_vec(),
        }
    }

    #[test]
    fn places_daemons() {
        let release = Some("0.2.0-alpha.24");
        assert_eq!(fit(&health("0.2.0-alpha.24", &[2]), release), Fit::Usable { update_to: None });
        assert_eq!(
            fit(&health("0.2.0-alpha.22", &[2]), release),
            Fit::Usable {
                update_to: Some("0.2.0-alpha.24".to_owned())
            }
        );
        assert_eq!(fit(&health("0.2.0-alpha.22", &[2]), None), Fit::Usable { update_to: None });
        assert_eq!(fit(&health("0.2.0-alpha.21", &[2]), release), Fit::DaemonTooOld);
        assert_eq!(fit(&Health::default(), release), Fit::DaemonTooOld);
        assert_eq!(fit(&health("0.3.0", &[3]), release), Fit::AppTooOld);
        assert_eq!(fit(&health("0.3.0", &[2, 3]), release), Fit::Usable { update_to: None });
    }
}
