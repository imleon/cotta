//! Cotta desktop core (docs/next-generation/desktop.md §3): connections to machines, this app's client key, the
//! Machine API v2 client and its event streams. No Rune dependency: everything here runs and is tested without a UI.
pub mod cli;
pub mod client;
pub mod cloud;
pub mod compat;
pub mod direct;
pub mod directory;
pub mod identity;
pub mod install;
pub mod machine;
pub mod paths;
pub mod pin;
pub mod route;
pub mod sse;
pub mod ssh;
pub mod state;
pub mod timeline;
pub mod update;

pub use cotta_protocol as api;
