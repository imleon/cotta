//! Machine API v2 types (docs/next-generation/daemon-api.md). The crate root is generated from
//! `schema/machine-api-v2.json` (the machine endpoints, as the TS daemon defined them); [`sessions`], [`timeline`]
//! and [`terminals`] are the revised contract, written here in Rust.
#![allow(clippy::all, missing_docs)]

pub mod sessions;
pub mod terminals;
pub mod timeline;

include!(concat!(env!("OUT_DIR"), "/v2.rs"));
