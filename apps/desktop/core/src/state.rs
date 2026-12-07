//! How the app sees a machine (docs/next-generation/machine-lifecycle.md §5): a chain judged in order, stopping at the
//! first link that fails: reachable, then compatible, then accessible, then usable. This Mac has setup steps before
//! the chain (install, start, register), as it is the one machine the app joins to the account itself. Claude Code is
//! not on the chain: a usable machine without it still shows its history.
use std::sync::Arc;
use std::time::Instant;

use crate::client::MachineClient;

#[derive(Clone)]
pub enum MachineState {
    Checking,
    /// The app isn't signed in to a Cotta account: no machine is connected until it is.
    SignedOut,
    /// This Mac, before it is one of the account's machines.
    Setup(Setup),
    /// 1. Its daemon doesn't answer.
    Unreachable(Unreachable),
    /// 2. Its daemon is outside what this app works with (`compat`).
    Incompatible(Incompatible),
    /// 3. Its daemon refused this app (the app's access was revoked, or the machine just left the account).
    NoAccess {
        message: String,
    },
    /// 4. Usable.
    Ready {
        client: Arc<MachineClient>,
        fingerprint: String,
        machine_id: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub enum Setup {
    /// No daemon installed. `command`: the line to run to install it by hand.
    NotInstalled { can_install: bool, command: Option<String> },
    Installing {
        /// The install's latest line of output, as it goes.
        step: Option<String>,
    },
    /// Running, not registered to the user's Cotta account yet.
    Unregistered { fingerprint: String },
    /// `cotta register` runs; the app approves its code for the account.
    Registering {
        fingerprint: String,
        user_code: Option<String>,
        verification_url: Option<String>,
    },
    /// Registered (as `machine_id`), but not to the account the app is signed in to: the account removed it, or it is
    /// another account's.
    NotOnAccount { machine_id: String, fingerprint: String },
    /// `details`: what the machine said (the install's output, the daemon's last log lines).
    Failed { message: String, details: Option<String> },
}

#[derive(Clone, Debug)]
pub struct Unreachable {
    pub message: String,
    pub details: Option<String>,
    /// When the account last heard from it (a machine other than This Mac).
    pub last_seen_ms: Option<i64>,
    /// This Mac's daemon, which the app can start (`MachineAction::Start`).
    pub can_start: bool,
    /// Being started.
    pub starting: bool,
    /// Tried again then by itself; none: when something changes (Retry, its addresses on the account).
    pub retry_at: Option<Instant>,
}

impl Unreachable {
    pub fn new(message: impl Into<String>) -> Unreachable {
        Unreachable {
            message: message.into(),
            details: None,
            last_seen_ms: None,
            can_start: false,
            starting: false,
            retry_at: None,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Incompatible {
    /// Older than this app's release: being updated to it, which running sessions outlive.
    Updating { from: String, to: String },
    /// Too old for this app to open a session with, so to ask it to update: reinstalled there. `command`: the line to
    /// run there.
    DaemonTooOld {
        version: Option<String>,
        command: Option<String>,
        details: Option<String>,
    },
    /// Speaks only a newer Machine API than this app: the app is updated.
    AppTooOld { version: Option<String> },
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

    /// Lost after being connected, and tried again by itself.
    pub fn reconnecting(&self) -> bool {
        matches!(self, MachineState::Unreachable(u) if u.retry_at.is_some())
    }

    pub fn failed(message: impl Into<String>, details: Option<String>) -> MachineState {
        MachineState::Setup(Setup::Failed {
            message: message.into(),
            details,
        })
    }
}

impl std::fmt::Debug for MachineState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MachineState::Checking => write!(f, "Checking"),
            MachineState::SignedOut => write!(f, "SignedOut"),
            MachineState::Setup(setup) => write!(f, "Setup({setup:?})"),
            MachineState::Unreachable(u) => write!(f, "Unreachable({})", u.message),
            MachineState::Incompatible(i) => write!(f, "Incompatible({i:?})"),
            MachineState::NoAccess { message } => write!(f, "NoAccess({message})"),
            MachineState::Ready { client, fingerprint, .. } => write!(f, "Ready({} {fingerprint})", client.base()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MachineAction {
    Retry,
    Install,
    Start,
    Register,
    /// Registers a machine that isn't on the account (`Setup::NotOnAccount`) to it, replacing its old registration.
    Reregister,
    CancelRegister,
    /// The app lost the machine (a request or event stream could not reach it).
    Lost(String),
    /// The machine was removed: its connection ends.
    Close,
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
