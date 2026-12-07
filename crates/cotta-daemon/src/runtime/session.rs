//! The sessions Cotta runs (daemon-api.md §3.4): one Claude Code per session, started for its first turn and closed
//! after it has been idle a while. Turns are submitted with the client's id, which becomes the prompt's uuid and so
//! the turn's id in the transcript; a retry with the same id is answered as before. Permission requests and questions
//! wait in the session's state until answered. What the session is doing goes to its followers (`state` events), and
//! so does the text Claude Code streams, until the transcript has it.
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cotta_protocol::sessions::{
    BackgroundTask, ContextUsage, PendingApproval, PermissionChoice, PermissionDecision, QuestionAnswer, SessionOwner, SessionPhase,
    SessionState, SubmitTurn, TurnAccepted, TurnOptions,
};
use cotta_protocol::timeline::{Block, BlockContent};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::claude::{self, Claude, Incoming};
use super::external::{ExternalSession, ExternalStatus};
use super::records::{Records, RuntimeRecord};
use super::shim;
use crate::history::live::Live;

/// A session's Claude Code is closed after this long without a turn or a background task.
pub const IDLE_CLOSE: Duration = Duration::from_secs(10 * 60);
/// How long Claude Code has to exit once its input is closed, then once told to.
const CLOSE_GRACE: Duration = Duration::from_secs(5);
/// Turn ids remembered per session, to answer retries.
const REMEMBERED_TURNS: usize = 64;
/// Why Cotta's turn ended when a Claude Code outside Cotta took the session up.
const TAKEN_OVER: &str = "Claude Code outside Cotta took the session over.";

pub struct Config {
    /// The shim: `[<cotta>, "shim"]`.
    pub shim: Vec<String>,
    pub socket_dir: PathBuf,
    /// Where Claude Code keeps its transcripts (a new session's goes in its project's folder there).
    pub projects_dir: PathBuf,
    /// The environment Claude Code starts with (a fresh login's).
    pub env: Vec<(String, String)>,
    /// Claude Code's executable; found on the environment's PATH when none.
    pub claude: Option<String>,
    pub idle_close: Duration,
    /// Where runtime records are kept, for a later daemon to take the shims over; none keeps no records.
    pub records: Option<PathBuf>,
    /// The machine's settings: the turn options a session runs with until it chooses its own, the threshold for
    /// compacting, and where Claude Code's model catalog is kept. None runs Claude Code with its own defaults.
    pub settings: Option<Arc<crate::settings::Settings>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RuntimeError {
    SessionNotFound,
    /// A turn is running: interrupt it or wait.
    Busy,
    InvalidTurnId,
    /// A Claude Code outside Cotta has the session open.
    External,
    RequestNotFound,
    /// The answers do not fit the questions asked.
    InvalidAnswers,
    /// No rule to add with the approval.
    InvalidUpdate,
    /// Claude Code could not be started or did not answer.
    Unavailable(String),
}

impl RuntimeError {
    pub fn code(&self) -> &'static str {
        match self {
            RuntimeError::SessionNotFound => "session_not_found",
            RuntimeError::Busy => "session_busy",
            RuntimeError::InvalidTurnId => "invalid_turn_id",
            RuntimeError::External => "session_external",
            RuntimeError::RequestNotFound => "request_not_found",
            RuntimeError::InvalidAnswers => "invalid_answers",
            RuntimeError::InvalidUpdate => "invalid_update",
            RuntimeError::Unavailable(_) => "claude_unavailable",
        }
    }
}

/// Where a running Claude Code is in its current turn's streaming.
#[derive(Default)]
struct Streaming {
    message_id: Option<String>,
}

struct Inner {
    claude: Option<Arc<Claude>>,
    /// Counts the Claude Codes started for the session: a driver of an older one changes nothing.
    generation: u64,
    state: SessionState,
    /// What the running Claude Code was told.
    applied: TurnOptions,
    accepted: VecDeque<String>,
    /// The request each pending approval came in, by request id.
    requests: HashMap<String, Value>,
    streaming: Streaming,
    /// Bumped whenever the session becomes busy or idle: an idle-close timer from before does nothing.
    idle_token: u64,
    /// Whether the session's transcript exists, so Claude Code resumes it.
    started: bool,
    /// The shim the session's runtime record names.
    saved_socket: Option<PathBuf>,
}

struct Session {
    id: String,
    cwd: PathBuf,
    inner: Mutex<Inner>,
    /// Starting Claude Code and submitting turns, one at a time.
    lifecycle: tokio::sync::Mutex<()>,
}

pub struct Manager {
    config: Config,
    live: Arc<Live>,
    records: Option<Records>,
    /// Sessions a Claude Code outside Cotta holds.
    external: Mutex<HashMap<String, ExternalSession>>,
    /// The permission mode each session was in before it went to plan.
    pre_plan: Mutex<HashMap<String, String>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
}

/// The phase that follows from the rest of the state.
fn phase(state: &SessionState) -> SessionPhase {
    if !state.pending_approvals.is_empty() {
        SessionPhase::Waiting
    } else if state.active_turn_id.is_some() {
        SessionPhase::Busy
    } else if !state.background_tasks.is_empty() {
        SessionPhase::Background
    } else {
        SessionPhase::Idle
    }
}

/// `requested` over `stored`, field by field.
fn merge(stored: &TurnOptions, requested: &TurnOptions) -> TurnOptions {
    TurnOptions {
        permission_mode: requested.permission_mode.clone().or_else(|| stored.permission_mode.clone()),
        model: requested.model.clone().or_else(|| stored.model.clone()),
        effort: requested.effort.clone().or_else(|| stored.effort.clone()),
    }
}

fn now_ms() -> u64 {
    crate::auth::now_ms()
}

impl Manager {
    pub fn new(config: Config, live: Arc<Live>) -> Arc<Manager> {
        Arc::new(Manager {
            records: config.records.clone().map(Records::new),
            external: Mutex::default(),
            pre_plan: Mutex::default(),
            config,
            live,
            sessions: Mutex::default(),
        })
    }

    /// The environment Claude Code starts with.
    pub fn environment(&self) -> &[(String, String)] {
        &self.config.env
    }

    /// Takes over the shims a previous daemon left running. A shim that is gone, or will not take this daemon, is
    /// forgotten: what its Claude Code wrote is in the transcript. The number taken over.
    pub async fn recover(self: &Arc<Self>) -> usize {
        let Some(records) = &self.records else { return 0 };
        let mut recovered = 0;
        for record in records.list() {
            if self.knows(&record.session_id) {
                continue;
            }
            let attached = match record.socket.exists() {
                true => Claude::attach(&record.socket, 0).await,
                false => Err(anyhow::anyhow!("its shim has exited")),
            };
            let (claude, incoming) = match attached {
                Ok(attached) => attached,
                Err(failure) => {
                    println!("Not taking over session {}: {failure:#}", record.session_id);
                    records.delete(&record.session_id, &record.socket);
                    continue;
                }
            };
            let session = self.session_or_new(&record.session_id, &record.cwd, true);
            let generation = {
                let mut inner = session.inner.lock().unwrap();
                inner.generation += 1;
                inner.claude = Some(claude.clone());
                inner.applied = record.applied;
                inner.accepted = record.accepted.into();
                inner.state.turn_options = record.turn_options;
                inner.state.background_tasks = record.background_tasks;
                inner.state.active_turn_id = record.active_turn_id;
                if inner.state.active_turn_id.is_some() {
                    self.live.set_running(&session.id, true);
                } else {
                    self.schedule_idle_close(&session, &mut inner);
                }
                self.publish(&session, &mut inner);
                inner.generation
            };
            tokio::spawn(self.clone().drive(session.clone(), generation, claude, incoming));
            recovered += 1;
        }
        recovered
    }

    /// Before the daemon exits: a session busy with a turn, a request or background tasks is left to run under its
    /// shim (its record saved), for the next daemon to take over; an idle one is closed, which costs less than a
    /// process kept. Waits a little for those to exit, so their shims do not wait for a daemon that will not come.
    pub async fn shutdown(&self) {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().unwrap().values().cloned().collect();
        let mut closing = Vec::new();
        for session in sessions {
            let mut inner = session.inner.lock().unwrap();
            let Some(claude) = inner.claude.clone() else { continue };
            if phase(&inner.state) == SessionPhase::Idle {
                claude.close(CLOSE_GRACE);
                closing.push(session.clone());
            } else {
                // Its record stays; this daemon forgets it (its driver's end changes nothing).
                inner.generation += 1;
                inner.claude = None;
                inner.saved_socket = None;
                claude.detach();
            }
        }
        for _ in 0..60 {
            if closing.iter().all(|s| s.inner.lock().unwrap().claude.is_none()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// The session's state; idle when Cotta does not run it.
    pub fn state(&self, session_id: &str) -> SessionState {
        self.live.state(session_id)
    }

    fn session(&self, session_id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(session_id).cloned()
    }

    fn session_or_new(&self, session_id: &str, cwd: &Path, started: bool) -> Arc<Session> {
        self.sessions
            .lock()
            .unwrap()
            .entry(session_id.to_owned())
            .or_insert_with(|| {
                Arc::new(Session {
                    id: session_id.to_owned(),
                    cwd: cwd.to_owned(),
                    inner: Mutex::new(Inner {
                        claude: None,
                        generation: 0,
                        // Options set before Cotta ran it.
                        state: SessionState {
                            turn_options: self.live.state(session_id).turn_options,
                            ..SessionState::default()
                        },
                        applied: TurnOptions::default(),
                        accepted: VecDeque::new(),
                        requests: HashMap::new(),
                        streaming: Streaming::default(),
                        idle_token: 0,
                        started,
                        saved_socket: None,
                    }),
                    lifecycle: tokio::sync::Mutex::new(()),
                })
            })
            .clone()
    }

    /// Sends the session's state to its followers. Called with the session's lock held, so states go out in order.
    fn publish(&self, session: &Session, inner: &mut Inner) {
        inner.state.phase = phase(&inner.state);
        inner.state.owner = inner.claude.is_some().then_some(SessionOwner::Cotta);
        self.live.set_state(&session.id, self.shown(&session.id, inner.state.clone()));
        let Some(records) = &self.records else { return };
        match &inner.claude {
            Some(claude) => {
                records.save(&RuntimeRecord {
                    session_id: session.id.clone(),
                    cwd: session.cwd.clone(),
                    socket: claude.socket().to_owned(),
                    pid: claude.pid(),
                    active_turn_id: inner.state.active_turn_id.clone(),
                    background_tasks: inner.state.background_tasks.clone(),
                    turn_options: inner.state.turn_options.clone(),
                    applied: inner.applied.clone(),
                    accepted: inner.accepted.iter().cloned().collect(),
                });
                inner.saved_socket = Some(claude.socket().to_owned());
            }
            None => {
                if let Some(socket) = inner.saved_socket.take() {
                    records.delete(&session.id, &socket);
                }
            }
        }
    }

    /// The state as shown: a Claude Code outside Cotta holding the session owns it, unless Cotta's runs a turn.
    fn shown(&self, session_id: &str, mut state: SessionState) -> SessionState {
        let external = self.external.lock().unwrap().get(session_id).cloned();
        if let Some(external) = external
            && state.active_turn_id.is_none()
        {
            state.owner = Some(SessionOwner::External);
            state.phase = match external.status {
                ExternalStatus::Busy => SessionPhase::Busy,
                ExternalStatus::Waiting => SessionPhase::Waiting,
                ExternalStatus::Idle if external.background => SessionPhase::Background,
                ExternalStatus::Idle => SessionPhase::Idle,
            };
        }
        state
    }

    /// The pids of Cotta's own Claude Codes, which are not outside it.
    pub fn own_pids(&self) -> HashSet<u32> {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().unwrap().values().cloned().collect();
        sessions
            .iter()
            .filter_map(|s| s.inner.lock().unwrap().claude.as_ref().and_then(|c| c.pid()))
            .collect()
    }

    /// Claude Codes outside Cotta took sessions up or let them go (see [`super::external`]). One that works on a
    /// session Cotta runs takes it over: Cotta's turn is interrupted and failed, and its Claude Code closed, so the two
    /// never write the same transcript.
    pub fn external_changed(self: &Arc<Self>, changes: Vec<(String, Option<ExternalSession>)>) {
        for (session_id, external) in changes {
            let active = external.as_ref().is_some_and(ExternalSession::active);
            {
                let mut map = self.external.lock().unwrap();
                match external {
                    Some(external) => map.insert(session_id.clone(), external),
                    None => map.remove(&session_id),
                };
            }
            let Some(session) = self.session(&session_id) else {
                let mut state = self.live.state(&session_id);
                state.owner = None;
                state.phase = SessionPhase::Idle;
                self.live.set_state(&session_id, self.shown(&session_id, state));
                continue;
            };
            let claude = {
                let mut inner = session.inner.lock().unwrap();
                self.publish(&session, &mut inner);
                if active { inner.claude.clone() } else { None }
            };
            if let Some(claude) = claude {
                let manager = self.clone();
                tokio::spawn(async move {
                    // Failed first: the result the interrupt brings must not settle it.
                    let busy = {
                        let mut inner = session.inner.lock().unwrap();
                        let busy = inner.state.active_turn_id.is_some();
                        manager.end_turn(&session, &mut inner, Some(TAKEN_OVER.into()));
                        busy
                    };
                    if busy {
                        let _ = claude.interrupt().await;
                    }
                    manager.retire(&session, &claude);
                });
            }
        }
    }

    /// Starts a new session in `cwd` with its first turn.
    pub async fn create(self: &Arc<Self>, cwd: &Path, turn: SubmitTurn) -> Result<TurnAccepted, RuntimeError> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
        let path = self
            .config
            .projects_dir
            .join(crate::history::projects::project_id(&cwd))
            .join(format!("{session_id}.jsonl"));
        self.live.set_path(&session_id, path);
        let session = self.session_or_new(&session_id, &cwd, false);
        self.submit_to(session, turn).await
    }

    /// Submits a turn to a session whose transcript is in `cwd`.
    /// `cwd` is needed only for a session Cotta has not run since it started.
    pub async fn submit(self: &Arc<Self>, session_id: &str, cwd: Option<&Path>, turn: SubmitTurn) -> Result<TurnAccepted, RuntimeError> {
        let session = match (self.session(session_id), cwd) {
            (Some(session), _) => session,
            (None, Some(cwd)) => self.session_or_new(session_id, cwd, true),
            (None, None) => return Err(RuntimeError::SessionNotFound),
        };
        self.submit_to(session, turn).await
    }

    /// Whether Cotta has run the session since it started.
    pub fn knows(&self, session_id: &str) -> bool {
        self.session(session_id).is_some()
    }

    async fn submit_to(self: &Arc<Self>, session: Arc<Session>, turn: SubmitTurn) -> Result<TurnAccepted, RuntimeError> {
        let turn_id = uuid::Uuid::parse_str(&turn.turn_id)
            .map_err(|_| RuntimeError::InvalidTurnId)?
            .hyphenated()
            .to_string();
        let accepted = |replayed| TurnAccepted {
            session_id: session.id.clone(),
            turn_id: turn_id.clone(),
            replayed,
        };
        let _lifecycle = session.lifecycle.lock().await;
        let wanted = {
            let inner = session.inner.lock().unwrap();
            if inner.accepted.contains(&turn_id) {
                return Ok(accepted(true));
            }
            if inner.state.active_turn_id.is_some() {
                return Err(RuntimeError::Busy);
            }
            let mut wanted = merge(&inner.state.turn_options, &turn.turn_options);
            if let Some(settings) = &self.config.settings {
                wanted = merge(&settings.turn_defaults(), &wanted);
            }
            self.note_plan(&session.id, &inner.state.turn_options, &wanted);
            wanted
        };
        if self.external.lock().unwrap().contains_key(&session.id) {
            return Err(RuntimeError::External);
        }
        let claude = self.ready(&session, &wanted).await?;
        {
            let mut inner = session.inner.lock().unwrap();
            // Taken up outside while Claude Code started.
            if self.external.lock().unwrap().contains_key(&session.id) {
                return Err(RuntimeError::External);
            }
            inner.accepted.push_back(turn_id.clone());
            if inner.accepted.len() > REMEMBERED_TURNS {
                inner.accepted.pop_front();
            }
            inner.state.turn_options = wanted;
            inner.state.active_turn_id = Some(turn_id.clone());
            inner.state.last_error = None;
            inner.streaming = Streaming::default();
            inner.idle_token += 1;
            self.live.set_running(&session.id, true);
            self.publish(&session, &mut inner);
        }
        let message = json!({
            "type": "user",
            "message": { "role": "user", "content": turn.text },
            "parent_tool_use_id": null,
            "parent_agent_id": null,
            "entrypoint": "cotta",
            "uuid": turn_id,
            "session_id": session.id,
            "timestamp": crate::env::now_iso(),
        });
        if !claude.send_user(&message) {
            let mut inner = session.inner.lock().unwrap();
            self.end_turn(&session, &mut inner, Some("Claude Code is gone".into()));
            return Err(RuntimeError::Unavailable("Claude Code is gone".into()));
        }
        Ok(accepted(false))
    }

    /// The session's Claude Code, started (or a replacement for an outdated one) and told the options wanted.
    async fn ready(self: &Arc<Self>, session: &Arc<Session>, wanted: &TurnOptions) -> Result<Arc<Claude>, RuntimeError> {
        let current = session.inner.lock().unwrap().claude.clone();
        if let Some(claude) = current {
            if !claude.outdated() {
                self.align(session, &claude, wanted).await?;
                return Ok(claude);
            }
            // A shim from an older Cotta: replaced while nothing runs.
            self.retire(session, &claude);
        }
        let claude = self.start(session, wanted).await?;
        // Into plan, when it started in the mode before.
        self.align(session, &claude, wanted).await?;
        Ok(claude)
    }

    async fn align(&self, session: &Session, claude: &Claude, wanted: &TurnOptions) -> Result<(), RuntimeError> {
        let applied = session.inner.lock().unwrap().applied.clone();
        let unavailable = |e: anyhow::Error| RuntimeError::Unavailable(format!("{e:#}"));
        if let Some(mode) = &wanted.permission_mode
            && wanted.permission_mode != applied.permission_mode
        {
            claude.set_permission_mode(mode).await.map_err(unavailable)?;
        }
        let mut settings = serde_json::Map::new();
        if let Some(model) = &wanted.model
            && wanted.model != applied.model
        {
            settings.insert("model".into(), json!(model));
        }
        if let Some(effort) = &wanted.effort
            && wanted.effort != applied.effort
        {
            settings.insert("effortLevel".into(), json!(effort));
        }
        if !settings.is_empty() {
            claude.apply_flag_settings(Value::Object(settings)).await.map_err(unavailable)?;
        }
        session.inner.lock().unwrap().applied = merge(&applied, wanted);
        Ok(())
    }

    /// Remembers the mode a session leaves for plan.
    fn note_plan(&self, session_id: &str, before: &TurnOptions, after: &TurnOptions) {
        if after.permission_mode.as_deref() == Some("plan") && before.permission_mode.as_deref() != Some("plan") {
            let mode = before.permission_mode.clone().unwrap_or_else(|| "default".into());
            self.pre_plan.lock().unwrap().insert(session_id.to_owned(), mode);
        }
    }

    /// The mode Claude Code starts in. Claude Code records the mode to go back to after a plan only when it goes
    /// into plan, so for plan it starts in the mode before and is then switched (see [`Manager::align`]).
    fn launch_mode(&self, session_id: &str, wanted: &TurnOptions) -> String {
        match wanted.permission_mode.as_deref() {
            Some("plan") => self
                .pre_plan
                .lock()
                .unwrap()
                .get(session_id)
                .cloned()
                .unwrap_or_else(|| "default".into()),
            Some(mode) => mode.to_owned(),
            None => "default".into(),
        }
    }

    /// The models Claude Code offers in `cwd` (its `initialize` answer, custom gateway models included), asked of a
    /// Claude Code started for nothing else and kept in the settings. Nothing is written: no prompt is sent.
    pub async fn query_models(&self, cwd: PathBuf) -> Result<Value, RuntimeError> {
        let id = uuid::Uuid::new_v4().to_string();
        let launch = self.launch(&id, &cwd, &TurnOptions::default(), false)?;
        let (claude, _incoming) = Claude::start(&launch)
            .await
            .map_err(|e| RuntimeError::Unavailable(format!("{e:#}")))?;
        let answer = claude.initialize().await;
        claude.close(CLOSE_GRACE);
        let answer = answer.map_err(|e| RuntimeError::Unavailable(format!("{e:#}")))?;
        if let Some(settings) = &self.config.settings {
            settings.set_models(&answer["models"]);
        }
        Ok(json!({ "models": answer["models"].as_array().cloned().unwrap_or_default() }))
    }

    fn launch(&self, session_id: &str, cwd: &Path, wanted: &TurnOptions, resume: bool) -> Result<shim::Launch, RuntimeError> {
        let options = claude::Options {
            session_id: session_id.to_owned(),
            resume,
            cwd: cwd.to_owned(),
            permission_mode: self.launch_mode(session_id, wanted),
            model: wanted.model.clone(),
            effort: wanted.effort.clone(),
        };
        let mut env = claude::environment(self.config.env.clone());
        if let Some(percent) = self.config.settings.as_ref().and_then(|s| s.auto_compact()) {
            env.retain(|(k, _)| k != "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
            env.push(("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE".into(), percent.to_string()));
        }
        let command = match &self.config.claude {
            Some(command) => command.clone(),
            None => {
                let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()).unwrap_or_default();
                crate::env::find_on_path("claude", path)
                    .ok_or_else(|| RuntimeError::Unavailable("Claude Code (`claude`) is not on the PATH".into()))?
            }
        };
        Ok(shim::Launch {
            shim: self.config.shim.clone(),
            socket_dir: self.config.socket_dir.clone(),
            cwd: cwd.to_owned(),
            env,
            command,
            args: claude::arguments(&options),
        })
    }

    async fn start(self: &Arc<Self>, session: &Arc<Session>, wanted: &TurnOptions) -> Result<Arc<Claude>, RuntimeError> {
        let resume = session.inner.lock().unwrap().started;
        let launch = self.launch(&session.id, &session.cwd, wanted, resume)?;
        let (claude, incoming) = Claude::start(&launch)
            .await
            .map_err(|e| RuntimeError::Unavailable(format!("{e:#}")))?;
        let generation = {
            let mut inner = session.inner.lock().unwrap();
            inner.generation += 1;
            inner.claude = Some(claude.clone());
            inner.applied = TurnOptions {
                permission_mode: Some(self.launch_mode(&session.id, wanted)),
                ..wanted.clone()
            };
            inner.started = true;
            inner.generation
        };
        tokio::spawn(self.clone().drive(session.clone(), generation, claude.clone(), incoming));
        match claude.initialize().await {
            Ok(answer) => {
                if let Some(settings) = &self.config.settings {
                    settings.set_models(&answer["models"]);
                }
            }
            Err(failure) => {
                self.retire(session, &claude);
                return Err(RuntimeError::Unavailable(format!("{failure:#}")));
            }
        }
        Ok(claude)
    }

    /// Lets the session's Claude Code go: its input closed, it exits when done.
    fn retire(&self, session: &Session, claude: &Arc<Claude>) {
        let mut inner = session.inner.lock().unwrap();
        if inner.claude.as_ref().is_some_and(|c| Arc::ptr_eq(c, claude)) {
            inner.claude = None;
            inner.generation += 1;
            inner.state.background_tasks.clear();
            self.publish(session, &mut inner);
        }
        claude.close(CLOSE_GRACE);
    }

    /// Ends the active turn: settled by its result, or failed for `error`.
    fn end_turn(&self, session: &Session, inner: &mut Inner, error: Option<String>) {
        if inner.state.active_turn_id.take().is_none() {
            return;
        }
        inner.state.last_error = error;
        inner.state.pending_approvals.clear();
        inner.requests.clear();
        inner.streaming = Streaming::default();
        self.live.set_running(&session.id, false);
        self.publish(session, inner);
    }

    /// Closes the session's Claude Code once it has been idle for the configured time.
    fn schedule_idle_close(self: &Arc<Self>, session: &Arc<Session>, inner: &mut Inner) {
        inner.idle_token += 1;
        let token = inner.idle_token;
        let (manager, session) = (self.clone(), session.clone());
        tokio::spawn(async move {
            tokio::time::sleep(manager.config.idle_close).await;
            let claude = {
                let inner = session.inner.lock().unwrap();
                let idle = inner.idle_token == token && phase(&inner.state) == SessionPhase::Idle;
                if idle { inner.claude.clone() } else { None }
            };
            if let Some(claude) = claude {
                manager.retire(&session, &claude);
            }
        });
    }

    async fn drive(
        self: Arc<Self>,
        session: Arc<Session>,
        generation: u64,
        claude: Arc<Claude>,
        mut incoming: mpsc::UnboundedReceiver<Incoming>,
    ) {
        while let Some(event) = incoming.recv().await {
            let current = session.inner.lock().unwrap().generation == generation;
            match event {
                Incoming::Message { seq, value } => {
                    if current {
                        self.message(&session, &claude, &value);
                    }
                    claude.handled(seq);
                }
                Incoming::Permission { request_id, request } => {
                    if !current {
                        claude.respond(&request_id, Err("The session moved on".into()));
                        continue;
                    }
                    let approval = approval(&request_id, &request);
                    let mut inner = session.inner.lock().unwrap();
                    inner.requests.insert(request_id, request);
                    inner.state.pending_approvals.push(approval);
                    self.publish(&session, &mut inner);
                    // Its tool call reaches the transcript shortly after.
                    self.live.wake(&session.id);
                }
                Incoming::Cancelled { request_id } => {
                    let mut inner = session.inner.lock().unwrap();
                    if inner.requests.remove(&request_id).is_some() {
                        inner.state.pending_approvals.retain(|a| a.request_id != request_id);
                        self.publish(&session, &mut inner);
                    }
                }
                Incoming::Ended { reason, exit } => {
                    let mut inner = session.inner.lock().unwrap();
                    if inner.generation == generation {
                        inner.claude = None;
                        inner.state.background_tasks.clear();
                        let clean = exit.is_some_and(|e| e.code == Some(0));
                        let error = (!clean || inner.state.active_turn_id.is_some()).then_some(reason);
                        self.end_turn(&session, &mut inner, error);
                        self.publish(&session, &mut inner);
                    }
                    break;
                }
            }
        }
    }

    /// One message from Claude Code.
    fn message(self: &Arc<Self>, session: &Arc<Session>, claude: &Arc<Claude>, value: &Value) {
        let main = value["parent_tool_use_id"].is_null();
        match (value["type"].as_str(), value["subtype"].as_str()) {
            (Some("stream_event"), _) if main => self.stream(session, &value["event"]),
            (Some("system"), Some("background_tasks_changed")) => {
                let tasks = value["tasks"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|t| {
                        Some(BackgroundTask {
                            task_id: t["task_id"].as_str()?.to_owned(),
                            task_type: t["task_type"].as_str().unwrap_or("task").to_owned(),
                        })
                    })
                    .collect();
                let mut inner = session.inner.lock().unwrap();
                inner.state.background_tasks = tasks;
                self.publish(session, &mut inner);
                if phase(&inner.state) == SessionPhase::Idle {
                    self.schedule_idle_close(session, &mut inner);
                }
            }
            (Some("system"), Some("init" | "status")) => {
                // The mode Claude Code is in, which a tool (ExitPlanMode) can change.
                if let Some(mode) = value["permissionMode"].as_str() {
                    let mut inner = session.inner.lock().unwrap();
                    if inner.state.turn_options.permission_mode.as_deref() != Some(mode) {
                        inner.state.turn_options.permission_mode = Some(mode.to_owned());
                        inner.applied.permission_mode = Some(mode.to_owned());
                        self.publish(session, &mut inner);
                    }
                }
            }
            (Some("result"), _) => {
                self.live.wake(&session.id);
                let mut inner = session.inner.lock().unwrap();
                self.end_turn(session, &mut inner, None);
                self.schedule_idle_close(session, &mut inner);
                drop(inner);
                let (manager, session, claude) = (self.clone(), session.clone(), claude.clone());
                tokio::spawn(async move { manager.refresh_context_usage(&session, &claude).await });
            }
            (Some("assistant" | "user"), _) => self.live.wake(&session.id),
            _ => {}
        }
    }

    /// Text and thinking as Claude Code streams them (`--include-partial-messages`).
    fn stream(&self, session: &Session, event: &Value) {
        let mut inner = session.inner.lock().unwrap();
        let Some(turn_id) = inner.state.active_turn_id.clone() else {
            return;
        };
        match event["type"].as_str() {
            Some("message_start") => inner.streaming.message_id = event["message"]["id"].as_str().map(str::to_owned),
            Some("content_block_start") => {
                let Some(message_id) = inner.streaming.message_id.clone() else {
                    return;
                };
                let content = match event["content_block"]["type"].as_str() {
                    Some("text") => BlockContent::AssistantText {
                        text: String::new(),
                        streaming: true,
                    },
                    Some("thinking") => BlockContent::Thinking {
                        text: Some(String::new()),
                        redacted: false,
                        streaming: true,
                        duration_ms: None,
                    },
                    _ => return,
                };
                let block = Block {
                    id: format!("{message_id}:{}", event["index"].as_u64().unwrap_or(0)),
                    timestamp_ms: Some(now_ms()),
                    content,
                };
                drop(inner);
                self.live.stream_block(&session.id, &turn_id, block);
            }
            Some("content_block_delta") => {
                let Some(message_id) = inner.streaming.message_id.clone() else {
                    return;
                };
                let delta = &event["delta"];
                let text = match delta["type"].as_str() {
                    Some("text_delta") => delta["text"].as_str(),
                    Some("thinking_delta") => delta["thinking"].as_str(),
                    _ => None,
                };
                if let Some(text) = text {
                    drop(inner);
                    let block_id = format!("{message_id}:{}", event["index"].as_u64().unwrap_or(0));
                    self.live.stream_delta(&session.id, &block_id, text);
                }
            }
            _ => {}
        }
    }

    async fn refresh_context_usage(&self, session: &Session, claude: &Claude) {
        let Ok(usage) = claude.context_usage().await else { return };
        let (Some(total), Some(max)) = (usage["totalTokens"].as_u64(), usage["maxTokens"].as_u64()) else {
            return;
        };
        let percentage = usage["percentage"]
            .as_f64()
            .unwrap_or_else(|| if max > 0 { total as f64 * 100.0 / max as f64 } else { 0.0 });
        let mut inner = session.inner.lock().unwrap();
        inner.state.context_usage = Some(ContextUsage {
            total_tokens: total,
            max_tokens: max,
            percentage,
        });
        self.publish(session, &mut inner);
    }

    /// Stops the running turn; nothing to do when none runs.
    pub async fn interrupt(&self, session_id: &str) -> Result<(), RuntimeError> {
        let Some(session) = self.session(session_id) else { return Ok(()) };
        let claude = {
            let inner = session.inner.lock().unwrap();
            if inner.state.active_turn_id.is_none() {
                return Ok(());
            }
            inner.claude.clone()
        };
        let Some(claude) = claude else { return Ok(()) };
        claude.interrupt().await.map_err(|e| RuntimeError::Unavailable(format!("{e:#}")))
    }

    /// The pending request `request_id` of the session, taken out of its state.
    fn take_request(
        &self,
        session_id: &str,
        request_id: &str,
        check: impl FnOnce(&PendingApproval) -> Result<(), RuntimeError>,
    ) -> Result<(Arc<Claude>, PendingApproval, Value), RuntimeError> {
        let session = self.session(session_id).ok_or(RuntimeError::RequestNotFound)?;
        let mut inner = session.inner.lock().unwrap();
        let claude = inner.claude.clone().ok_or(RuntimeError::RequestNotFound)?;
        let approval = inner
            .state
            .pending_approvals
            .iter()
            .find(|a| a.request_id == request_id)
            .cloned()
            .ok_or(RuntimeError::RequestNotFound)?;
        check(&approval)?;
        let request = inner.requests.remove(request_id).unwrap_or(Value::Null);
        inner.state.pending_approvals.retain(|a| a.request_id != request_id);
        self.publish(&session, &mut inner);
        Ok((claude, approval, request))
    }

    /// Answers a permission request (not a question: see [`Manager::answer`]).
    pub fn decide(&self, session_id: &str, request_id: &str, decision: PermissionDecision) -> Result<(), RuntimeError> {
        let (claude, approval, _) = self.take_request(session_id, request_id, |approval| {
            if approval.tool_name == "AskUserQuestion" {
                return Err(RuntimeError::RequestNotFound);
            }
            if decision.decision == PermissionChoice::AllowSuggestion
                && approval.tool_name != "ExitPlanMode"
                && approval.suggestion.is_none()
            {
                return Err(RuntimeError::InvalidUpdate);
            }
            Ok(())
        })?;
        let response = match decision.decision {
            PermissionChoice::Deny => json!({
                "behavior": "deny",
                "message": deny_message(&approval.tool_name, decision.message.as_deref()),
                "toolUseID": approval.tool_use_id,
            }),
            choice => {
                let mut allow = json!({ "behavior": "allow", "updatedInput": approval.input, "toolUseID": approval.tool_use_id });
                if choice == PermissionChoice::AllowSuggestion {
                    // Approving a plan "for good" leaves plan mode for the default one.
                    allow["updatedPermissions"] = if approval.tool_name == "ExitPlanMode" {
                        json!([{ "type": "setMode", "mode": "default", "destination": "session" }])
                    } else {
                        json!([approval.suggestion])
                    };
                }
                allow
            }
        };
        claude.respond(request_id, Ok(response));
        Ok(())
    }

    /// Answers AskUserQuestion: the answers go into the tool's input; none declines.
    pub fn answer(&self, session_id: &str, request_id: &str, answer: QuestionAnswer) -> Result<(), RuntimeError> {
        let (claude, approval, _) = self.take_request(session_id, request_id, |approval| {
            if approval.tool_name != "AskUserQuestion" || approval.tool_use_id != answer.tool_use_id {
                return Err(RuntimeError::RequestNotFound);
            }
            match &answer.answers {
                Some(answers) if !answers_fit(&approval.input, answers) => Err(RuntimeError::InvalidAnswers),
                _ => Ok(()),
            }
        })?;
        let response = match answer.answers {
            Some(answers) => {
                let mut input = approval.input.clone();
                input["answers"] = json!(answers);
                if let Some(annotations) = answer.annotations {
                    input["annotations"] = annotations;
                }
                json!({ "behavior": "allow", "updatedInput": input, "toolUseID": approval.tool_use_id })
            }
            None => json!({ "behavior": "deny", "message": "User declined to answer questions.", "toolUseID": approval.tool_use_id }),
        };
        claude.respond(request_id, Ok(response));
        Ok(())
    }

    /// Changes the session's own options; its Claude Code is told at the next turn.
    pub fn set_options(&self, session_id: &str, options: TurnOptions) -> SessionState {
        if let Some(session) = self.session(session_id) {
            let mut inner = session.inner.lock().unwrap();
            let merged = merge(&inner.state.turn_options, &options);
            self.note_plan(session_id, &inner.state.turn_options, &merged);
            inner.state.turn_options = merged;
            self.publish(&session, &mut inner);
            return inner.state.clone();
        }
        let mut state = self.live.state(session_id);
        let merged = merge(&state.turn_options, &options);
        self.note_plan(session_id, &state.turn_options, &merged);
        state.turn_options = merged;
        self.live.set_state(session_id, state.clone());
        state
    }
}

/// What the App shows for a permission request.
fn approval(request_id: &str, request: &Value) -> PendingApproval {
    let text = |key: &str| request[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let tool_name = request["tool_name"].as_str().unwrap_or_default().to_owned();
    PendingApproval {
        request_id: request_id.to_owned(),
        tool_use_id: request["tool_use_id"].as_str().unwrap_or_default().to_owned(),
        input: request["input"].clone(),
        title: text("title"),
        display_name: text("display_name"),
        description: text("description"),
        suggestion: (tool_name != "ExitPlanMode")
            .then(|| request["permission_suggestions"].get(0).cloned())
            .flatten(),
        tool_name,
    }
}

/// A denial's message; for a plan, the user's feedback told to Claude as Claude Code tells it.
fn deny_message(tool_name: &str, message: Option<&str>) -> String {
    match message.map(str::trim).filter(|m| !m.is_empty()) {
        Some(feedback) if tool_name == "ExitPlanMode" => format!(
            "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n{feedback}"
        ),
        Some(message) => message.to_owned(),
        None => "Denied by user.".into(),
    }
}

/// Every answer is to a question asked, and none is blank.
fn answers_fit(input: &Value, answers: &std::collections::BTreeMap<String, String>) -> bool {
    let asked: Vec<&str> = input["questions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| q["question"].as_str())
        .collect();
    answers
        .iter()
        .all(|(question, answer)| asked.contains(&question.as_str()) && !answer.trim().is_empty())
}

#[cfg(test)]
pub(crate) mod tests;
