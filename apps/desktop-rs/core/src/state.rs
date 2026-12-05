//! A machine's connection, one step at a time (the setup steps the app shows and their actions).
use std::sync::Arc;
use std::time::Instant;

use crate::client::MachineClient;

#[derive(Clone)]
pub enum MachineState {
    Checking,
    /// The app isn't signed in to a Cotta account: no machine is connected until it is.
    SignedOut,
    /// The machine is registered (as `machine_id`), but not to the account the app is signed in to: the account
    /// removed it, or it is another account's.
    NotOnAccount {
        machine_id: String,
        fingerprint: String,
    },
    /// SSH: the host's key isn't known yet; connecting needs the user to confirm these fingerprints.
    HostUnknown {
        fingerprints: Vec<String>,
    },
    /// No daemon installed. `command`: the line to run on the machine to install it by hand.
    NotInstalled {
        can_install: bool,
        command: Option<String>,
    },
    Installing {
        /// The install's latest line of output, as it goes.
        step: Option<String>,
    },
    /// The daemon runs an older release than this app's: it is updated and restarts (This Mac).
    Updating {
        from: String,
        to: String,
    },
    /// Installed but not answering; starting runs it as a login service.
    NotRunning,
    Starting,
    /// Running, not registered to the user's Cotta account yet.
    Unregistered {
        fingerprint: String,
    },
    /// `cotta register` waits for the user to approve the code in the browser.
    Registering {
        fingerprint: String,
        user_code: Option<String>,
        verification_url: Option<String>,
    },
    /// A direct machine not paired yet: the user runs `install_command` (or `connect_command`, when Cotta is installed)
    /// on it; the app keeps trying `address` and pairs as soon as the machine listens with the code.
    AwaitingConnect {
        address: String,
        install_command: Option<String>,
        connect_command: String,
        code_expires_at_ms: i64,
    },
    /// Pairing this app's key with the daemon.
    Pairing,
    Ready {
        client: Arc<MachineClient>,
        fingerprint: String,
        machine_id: Option<String>,
    },
    /// Was connected and lost the connection; retried with backoff.
    Reconnecting {
        message: String,
        retry_at: Instant,
    },
    /// `details`: what the machine said (service status, the daemon's last log lines).
    Error {
        message: String,
        details: Option<String>,
    },
}

impl MachineState {
    pub fn client(&self) -> Option<&Arc<MachineClient>> {
        match self {
            MachineState::Ready { client, .. } => Some(client),
            _ => None,
        }
    }

    pub fn ready(&self) -> bool {
        matches!(self, MachineState::Ready { .. })
    }
}

impl std::fmt::Debug for MachineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MachineState::Ready { client, fingerprint, .. } => write!(f, "Ready({} {fingerprint})", client.base()),
            MachineState::Error { message, .. } => write!(f, "Error({message})"),
            MachineState::Reconnecting { message, .. } => write!(f, "Reconnecting({message})"),
            other => write!(
                f,
                "{}",
                match other {
                    MachineState::Checking => "Checking",
                    MachineState::SignedOut => "SignedOut",
                    MachineState::NotOnAccount { .. } => "NotOnAccount",
                    MachineState::HostUnknown { .. } => "HostUnknown",
                    MachineState::NotInstalled { .. } => "NotInstalled",
                    MachineState::Installing { .. } => "Installing",
                    MachineState::Updating { .. } => "Updating",
                    MachineState::NotRunning => "NotRunning",
                    MachineState::Starting => "Starting",
                    MachineState::Unregistered { .. } => "Unregistered",
                    MachineState::Registering { .. } => "Registering",
                    MachineState::Pairing => "Pairing",
                    MachineState::AwaitingConnect { .. } => "AwaitingConnect",
                    _ => "?",
                }
            ),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MachineAction {
    Retry,
    TrustHost,
    Install,
    Start,
    Register,
    /// Registers a machine that isn't on the account (`NotOnAccount`) to it, replacing its old registration.
    Reregister,
    CancelRegister,
    /// The app lost the machine (a request or event stream could not reach it).
    Lost(String),
    /// The machine was removed: its connection ends.
    Close,
    /// A direct machine not paired yet: a fresh pairing code.
    NewCode,
}

/// `a` compared with `b` as Cotta versions (`0.2.0-alpha.21`): numeric parts, then a pre-release sorts before the
/// release and pre-releases compare part by part.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    fn split(v: &str) -> (Vec<u64>, Option<Vec<&str>>) {
        let (core, pre) = v.split_once('-').map_or((v, None), |(c, p)| (c, Some(p)));
        (
            core.split('.').map(|n| n.parse().unwrap_or(0)).collect(),
            pre.map(|p| p.split('.').collect()),
        )
    }
    let ((ca, pa), (cb, pb)) = (split(a), split(b));
    match ca.cmp(&cb) {
        Ordering::Equal => {}
        other => return other,
    }
    match (pa, pb) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(pa), Some(pb)) => {
            for (x, y) in pa.iter().zip(&pb) {
                let order = match (x.parse::<u64>(), y.parse::<u64>()) {
                    (Ok(x), Ok(y)) => x.cmp(&y),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    _ => x.cmp(y),
                };
                if order != Ordering::Equal {
                    return order;
                }
            }
            pa.len().cmp(&pb.len())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering::*;

    use super::compare_versions;

    #[test]
    fn orders_releases() {
        assert_eq!(compare_versions("0.2.0-alpha.9", "0.2.0-alpha.21"), Less);
        assert_eq!(compare_versions("0.2.0", "0.2.0-alpha.21"), Greater);
        assert_eq!(compare_versions("0.10.0", "0.9.9"), Greater);
        assert_eq!(compare_versions("0.2.0-alpha.21", "0.2.0-alpha.21"), Equal);
    }
}
