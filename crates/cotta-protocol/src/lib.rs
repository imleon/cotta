//! Machine API v2 types (docs/next-generation/daemon-api.md). The crate root is generated from the TS daemon's Zod
//! contract; [`timeline`] is the revised timeline, written here in Rust as the contract for the Rust daemon.
#![allow(clippy::all, missing_docs)]

pub mod sessions;
pub mod terminals;
pub mod timeline;

include!(concat!(env!("OUT_DIR"), "/v2.rs"));
