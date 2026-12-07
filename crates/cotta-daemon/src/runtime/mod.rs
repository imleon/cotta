//! The R domain (docs/next-generation/daemon.md §3): each session's Claude Code, kept running under a shim so it
//! outlives daemon restarts, and driven over its stream-json control protocol.
pub mod claude;
pub mod external;
pub mod records;
pub mod session;
pub mod shim;
pub mod terminal;
