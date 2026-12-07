//! Claude Code's stream-json control protocol over a shim: starting it (arguments, environment), the requests the
//! daemon makes (`initialize`, `interrupt`, `set_permission_mode`, `apply_flag_settings`, `get_context_usage`), the
//! permission requests Claude Code makes (`can_use_tool`), and acknowledging what is handled, so a daemon that
//! restarts mid-turn gets again from the shim whatever it had not finished: a message not yet acted on, a permission
//! request not yet answered.
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use super::shim::{self, Event, Exit, Shim, Signal};

pub const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
pub const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(10);
pub const ACTION_TIMEOUT: Duration = Duration::from_secs(15);
pub const CONTEXT_USAGE_TIMEOUT: Duration = Duration::from_secs(10);

/// How to start a session's Claude Code.
#[derive(Clone, Debug, Default)]
pub struct Options {
    pub session_id: String,
    /// Resume the session (`--resume`), else start it with this id (`--session-id`).
    pub resume: bool,
    pub cwd: PathBuf,
    pub permission_mode: String,
    pub model: Option<String>,
    pub effort: Option<String>,
}

/// `claude -p` as a long-lived session: stream-json both ways, permission requests over stdio, partial messages for
/// the text being streamed. No settings or system prompt overrides: Claude Code finds its own configuration.
pub fn arguments(options: &Options) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-prompt-tool",
        "stdio",
        "--include-partial-messages",
        "--allow-dangerously-skip-permissions",
    ]
    .map(String::from)
    .into();
    args.extend([
        if options.resume { "--resume" } else { "--session-id" }.into(),
        options.session_id.clone(),
    ]);
    args.extend(["--permission-mode".into(), options.permission_mode.clone()]);
    if let Some(model) = &options.model {
        args.extend(["--model".into(), model.clone()]);
    }
    if let Some(effort) = &options.effort {
        args.extend(["--effort".into(), effort.clone()]);
    }
    args
}

/// A fresh login's environment (see [`crate::env::login_session_environment`]) and what Cotta tells Claude Code: who
/// started it, no self-update, and to report its session state.
pub fn environment(login: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = login
        .into_iter()
        .filter(|(k, _)| k != "CLAUDECODE" && k != "CLAUDE_AGENT_SDK_VERSION")
        .collect();
    for (name, value) in [
        ("CLAUDE_CODE_ENTRYPOINT", "cotta"),
        ("DISABLE_AUTOUPDATER", "1"),
        ("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1"),
        ("CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS", "1"),
    ] {
        env.retain(|(k, _)| k != name);
        env.push((name.into(), value.into()));
    }
    env
}

/// What Claude Code says, as the session handles it.
#[derive(Debug)]
pub enum Incoming {
    /// A message (assistant, user, system, result, stream_event, …). Call [`Claude::handled`] with `seq` once it is
    /// acted on.
    Message { seq: u64, value: Value },
    /// `can_use_tool`: answer with [`Claude::respond`].
    Permission { request_id: String, request: Value },
    /// Claude Code no longer waits for that permission request.
    Cancelled { request_id: String },
    /// Claude Code exited, or the shim was lost; nothing follows.
    Ended { exit: Option<Exit>, reason: String },
}

/// Which shim lines are handled: everything below the lowest one still open is acknowledged.
#[derive(Default)]
struct Acks {
    highest: u64,
    acked: u64,
    open: BTreeSet<u64>,
}

impl Acks {
    fn open(&mut self, seq: u64) {
        self.highest = self.highest.max(seq);
        self.open.insert(seq);
    }

    /// Closes `seq`; the new acknowledgement, if it moved.
    fn close(&mut self, seq: u64) -> Option<u64> {
        self.open.remove(&seq);
        let safe = self.open.first().map_or(self.highest, |first| first - 1);
        (safe > self.acked).then(|| {
            self.acked = safe;
            safe
        })
    }
}

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

/// A session's Claude Code, reached through its shim.
pub struct Claude {
    shim: Shim,
    pending: Pending,
    acks: Arc<Mutex<Acks>>,
    /// The shim line of each open permission request, closed when answered.
    permissions: Arc<Mutex<HashMap<String, u64>>>,
}

impl Claude {
    /// Starts Claude Code under a new shim.
    pub async fn start(launch: &shim::Launch) -> anyhow::Result<(Arc<Claude>, mpsc::UnboundedReceiver<Incoming>)> {
        let (shim, events) = Shim::start(launch).await?;
        Ok(Claude::wrap(shim, events, 0))
    }

    /// Takes over the shim a previous daemon started, after the last line it acknowledged.
    pub async fn attach(socket: &std::path::Path, acked: u64) -> anyhow::Result<(Arc<Claude>, mpsc::UnboundedReceiver<Incoming>)> {
        let (shim, events) = Shim::attach(socket, acked).await?;
        Ok(Claude::wrap(shim, events, acked))
    }

    fn wrap(shim: Shim, mut events: mpsc::UnboundedReceiver<Event>, acked: u64) -> (Arc<Claude>, mpsc::UnboundedReceiver<Incoming>) {
        let claude = Arc::new(Claude {
            shim,
            pending: Arc::default(),
            acks: Arc::new(Mutex::new(Acks {
                highest: acked,
                acked,
                open: BTreeSet::new(),
            })),
            permissions: Arc::default(),
        });
        let (incoming, receiver) = mpsc::unbounded_channel();
        let reader = claude.clone();
        tokio::spawn(async move {
            let mut stderr = String::new();
            let ended = loop {
                match events.recv().await {
                    Some(Event::Stdout { seq, line }) => {
                        reader.acks.lock().unwrap().open(seq);
                        match reader.receive(seq, &line, &incoming) {
                            Ok(()) => {}
                            Err(failure) => {
                                reader.shim.signal(Signal::Term);
                                break Incoming::Ended {
                                    exit: None,
                                    reason: format!("Claude Code wrote something unreadable: {failure}"),
                                };
                            }
                        }
                    }
                    Some(Event::Stderr(line)) => {
                        stderr.push_str(&String::from_utf8_lossy(&line));
                        stderr.push('\n');
                        if stderr.len() > 8192 {
                            stderr.drain(..stderr.len() - 8192);
                        }
                    }
                    Some(Event::Exited(exit)) => {
                        // Nothing it wrote can be needed again: the shim exits once all is acknowledged.
                        let highest = reader.acks.lock().unwrap().highest;
                        reader.shim.acknowledge(highest);
                        let reason = format!("Claude Code exited ({}). {}", describe(&exit), stderr.trim());
                        break Incoming::Ended {
                            exit: Some(exit),
                            reason: reason.trim().to_owned(),
                        };
                    }
                    Some(Event::Lost(reason)) => {
                        break Incoming::Ended {
                            exit: None,
                            reason: format!("Lost the shim: {reason}"),
                        };
                    }
                    None => {
                        break Incoming::Ended {
                            exit: None,
                            reason: "Lost the shim".into(),
                        };
                    }
                }
            };
            for (_, waiter) in reader.pending.lock().unwrap().drain() {
                let _ = waiter.send(Err("Claude Code exited".into()));
            }
            let _ = incoming.send(ended);
        });
        (claude, receiver)
    }

    fn receive(&self, seq: u64, line: &[u8], incoming: &mpsc::UnboundedSender<Incoming>) -> anyhow::Result<()> {
        let value: Value = serde_json::from_slice(line)?;
        match value["type"].as_str() {
            Some("control_response") => {
                let response = &value["response"];
                let id = response["request_id"]
                    .as_str()
                    .ok_or_else(|| anyhow!("a control response without its id"))?;
                if let Some(waiter) = self.pending.lock().unwrap().remove(id) {
                    let _ = waiter.send(match response["subtype"].as_str() {
                        Some("success") => Ok(response["response"].clone()),
                        _ => Err(response["error"].as_str().unwrap_or("unspecified error").to_owned()),
                    });
                }
                self.handled(seq);
            }
            Some("control_request") => {
                let id = value["request_id"]
                    .as_str()
                    .ok_or_else(|| anyhow!("a control request without its id"))?
                    .to_owned();
                let request = value["request"].clone();
                if request["subtype"] == "can_use_tool" {
                    // Open until answered: a daemon that restarts meanwhile gets the request again.
                    self.permissions.lock().unwrap().insert(id.clone(), seq);
                    let _ = incoming.send(Incoming::Permission { request_id: id, request });
                } else {
                    self.write(&json!({ "type": "control_response",
                        "response": { "subtype": "error", "request_id": id,
                                      "error": format!("Unsupported control request: {}", request["subtype"]) } }));
                    self.handled(seq);
                }
            }
            Some("control_cancel_request") => {
                let id = value["request_id"].as_str().unwrap_or_default().to_owned();
                if let Some(seq) = self.permissions.lock().unwrap().remove(&id) {
                    self.handled(seq);
                }
                let _ = incoming.send(Incoming::Cancelled { request_id: id });
                self.handled(seq);
            }
            Some("keep_alive") => self.handled(seq),
            Some(_) => {
                let _ = incoming.send(Incoming::Message { seq, value });
            }
            None => bail!("a frame without its type"),
        }
        Ok(())
    }

    fn write(&self, value: &Value) -> bool {
        self.shim.input(&value.to_string())
    }

    /// A message is acted on: the shim may drop it (and every line before the lowest still open).
    pub fn handled(&self, seq: u64) {
        let moved = self.acks.lock().unwrap().close(seq);
        if let Some(acked) = moved {
            self.shim.acknowledge(acked);
        }
    }

    /// The last line acknowledged: where a daemon taking the shim over resumes.
    pub fn acknowledged(&self) -> u64 {
        self.acks.lock().unwrap().acked
    }

    pub fn socket(&self) -> &std::path::Path {
        &self.shim.socket
    }

    pub fn pid(&self) -> Option<u32> {
        self.shim.hello.pid
    }

    pub fn outdated(&self) -> bool {
        self.shim.outdated()
    }

    /// Lets go of Claude Code, which runs on under its shim for a later daemon (see [`Claude::attach`]).
    pub fn detach(&self) {
        self.shim.detach();
    }

    /// Sends a user message (stream-json input).
    pub fn send_user(&self, message: &Value) -> bool {
        self.write(message)
    }

    /// Answers a permission request: `Ok` with `{behavior: allow|deny, …}`, or an error.
    pub fn respond(&self, request_id: &str, response: Result<Value, String>) {
        let body = match response {
            Ok(response) => json!({ "subtype": "success", "request_id": request_id, "response": response }),
            Err(error) => json!({ "subtype": "error", "request_id": request_id, "error": error }),
        };
        self.write(&json!({ "type": "control_response", "response": body }));
        let seq = self.permissions.lock().unwrap().remove(request_id);
        if let Some(seq) = seq {
            self.handled(seq);
        }
    }

    /// Makes a control request and waits for its answer.
    pub async fn request(&self, request: Value, timeout: Duration) -> anyhow::Result<Value> {
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), sender);
        let subtype = request["subtype"].as_str().unwrap_or("?").to_owned();
        if !self.write(&json!({ "type": "control_request", "request_id": id, "request": request })) {
            self.pending.lock().unwrap().remove(&id);
            bail!("Claude Code is gone");
        }
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(error))) => bail!("Claude Code refused {subtype}: {error}"),
            Ok(Err(_)) => bail!("Claude Code exited"),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                self.write(&json!({ "type": "control_cancel_request", "request_id": id }));
                bail!("Claude Code did not answer {subtype} in time")
            }
        }
    }

    /// Starts the session: Claude Code answers with its commands, models and account.
    pub async fn initialize(&self) -> anyhow::Result<Value> {
        self.request(json!({ "subtype": "initialize", "hooks": {} }), INITIALIZE_TIMEOUT)
            .await
    }

    pub async fn interrupt(&self) -> anyhow::Result<()> {
        self.request(json!({ "subtype": "interrupt" }), INTERRUPT_TIMEOUT).await.map(drop)
    }

    pub async fn set_permission_mode(&self, mode: &str) -> anyhow::Result<()> {
        self.request(json!({ "subtype": "set_permission_mode", "mode": mode }), ACTION_TIMEOUT)
            .await
            .map(drop)
    }

    /// Changes the model and effort for the next turns (`{model?, effortLevel?}`).
    pub async fn apply_flag_settings(&self, settings: Value) -> anyhow::Result<()> {
        self.request(json!({ "subtype": "apply_flag_settings", "settings": settings }), ACTION_TIMEOUT)
            .await
            .map(drop)
    }

    pub async fn context_usage(&self) -> anyhow::Result<Value> {
        self.request(
            json!({ "subtype": "get_context_usage", "detail": "summary" }),
            CONTEXT_USAGE_TIMEOUT,
        )
        .await
    }

    /// Ends Claude Code gently: its stdin closes and it exits when done; `TERM` and then `KILL` if it lingers.
    pub fn close(self: &Arc<Self>, grace: Duration) {
        self.shim.close_input();
        let claude = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            claude.shim.signal(Signal::Term);
            tokio::time::sleep(grace).await;
            claude.shim.signal(Signal::Kill);
        });
    }
}

fn describe(exit: &Exit) -> String {
    match (&exit.code, &exit.signal) {
        (_, Some(signal)) => signal.as_str().map_or_else(|| signal.to_string(), str::to_owned),
        (Some(code), None) => format!("code {code}"),
        (None, None) => "unknown".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acknowledges_below_the_lowest_line_still_open() {
        let mut acks = Acks::default();
        for seq in 1..=4 {
            acks.open(seq);
        }
        assert_eq!(acks.close(2), None);
        assert_eq!(acks.close(1), Some(2));
        assert_eq!(acks.close(4), None);
        assert_eq!(acks.close(3), Some(4));
    }

    #[test]
    fn starts_claude_code_as_a_session_with_cottas_environment() {
        let args = arguments(&Options {
            session_id: "s1".into(),
            resume: true,
            permission_mode: "default".into(),
            model: Some("opus".into()),
            ..Options::default()
        });
        let joined = args.join(" ");
        assert!(joined.starts_with("-p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio"));
        assert!(joined.contains("--resume s1") && joined.contains("--model opus") && !joined.contains("--effort"));
        let env = environment(vec![("CLAUDECODE".into(), "1".into()), ("HOME".into(), "/h".into())]);
        assert!(env.iter().all(|(k, _)| k != "CLAUDECODE"));
        assert!(env.contains(&("CLAUDE_CODE_ENTRYPOINT".into(), "cotta".into())));
    }
}
