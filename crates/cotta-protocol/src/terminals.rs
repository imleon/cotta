//! Terminals (daemon-api.md §3.5): shells the machine runs for the account's apps, which outlive the daemon.
//! `GET /api/v2/terminals` lists them, `POST` starts one, `DELETE /api/v2/terminals/:id` closes one, and
//! `GET /api/v2/terminals/:id/ws` (a WebSocket) carries its input and output: output as binary messages, the rest as
//! JSON text messages. Requests that carry `Origin` (a web page) are refused.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInfo {
    pub terminal_id: String,
    pub cwd: String,
    pub created_at_ms: u64,
    /// An app has it open.
    pub attached: bool,
}

/// `POST /api/v2/terminals`: in `cwd` (home when none), of `cols` × `rows` (80 × 24 when none).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTerminal {
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
}

/// What the app sends on a terminal's WebSocket.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TerminalInput {
    Input { data: String },
    Resize { cols: u16, rows: u16 },
}

/// What the machine sends on a terminal's WebSocket besides output: the shell ended (the socket then closes).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum TerminalNotice {
    Exit {
        exit_code: Option<i32>,
        signal: Option<serde_json::Value>,
    },
}

/// WebSocket close codes besides the standard ones.
pub mod close {
    /// The terminal was opened on another connection.
    pub const OPENED_ELSEWHERE: u16 = 4000;
    /// The app's access to the machine was revoked.
    pub const CLIENT_REVOKED: u16 = 4401;
    /// No such terminal, or its shell has ended.
    pub const ENDED: u16 = 4404;
}
