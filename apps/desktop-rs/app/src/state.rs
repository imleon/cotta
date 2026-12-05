//! The app's state: the machines, their projects and sessions, and the open session's timeline. The open session
//! (or new session) belongs to the current machine, `App::current`.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use cotta_core::api::{
    DirectoryListingV2, EffortLevel, ModelCatalogItem, PendingApproval, PermissionMode, ProjectSummary, QuestionItem, SessionDetailV2,
    SessionSummary, SettingsV2, TimelineBlockV2, TurnV2,
};
use cotta_core::client::MachineClient;
use cotta_core::cloud::CloudState;
use cotta_core::directory::{AccountMachine, MachineEntry, MachineKind};
use cotta_core::machine::MachineHandle;
use cotta_core::state::{MachineAction, MachineState};
use cotta_core::timeline::{Change, SessionTimeline, block_id};
use rune::{AppHandle, Image, ImageCache, TextEdit, Tx};
use rune_kit::diff::{DiffState, FileDiff};
use rune_kit::shell::PaneState;
use serde_json::json;

use crate::bridge::Core;

/// A project in the sidebar, with the sessions loaded for it.
pub struct Project {
    pub summary: ProjectSummary,
    pub sessions: Vec<SessionSummary>,
    pub open: bool,
    pub more: Option<String>,
}

/// A machine in the sidebar: its connection and what was read from it.
pub struct Machine {
    pub id: String,
    pub kind: MachineKind,
    pub label: String,
    /// A direct machine's address, with the network interface it listens on when known.
    pub address: Option<String>,
    /// Whether Claude Code is installed there, once the connected machine said (None: not known yet).
    pub claude: Option<cotta_core::api::ClaudeCliStatusV2>,
    pub handle: MachineHandle,
    pub state: MachineState,
    pub projects: Vec<Project>,
    pub projects_error: Option<String>,
    pub settings: Option<SettingsV2>,
    /// Models by project; empty while loading.
    pub models: HashMap<String, Vec<ModelCatalogItem>>,
    /// The machine events stream follows this generation; a stream for an older one stops.
    pub watch: Arc<std::sync::atomic::AtomicU64>,
    pub open: bool,
}

/// `host:port (interface)`, or the address alone.
pub fn with_interface(address: &str, interface: Option<&str>) -> String {
    match interface {
        Some(interface) => format!("{address} ({interface})"),
        None => address.to_owned(),
    }
}

fn shown_address(entry: &MachineEntry) -> Option<String> {
    entry.address.as_deref().map(|a| with_interface(a, entry.interface.as_deref()))
}

impl Machine {
    /// Claude Code is known to be missing there (or unusable): sessions can't run on it.
    pub fn without_claude(&self) -> bool {
        self.state.ready()
            && self
                .claude
                .as_ref()
                .is_some_and(|c| !matches!(c, cotta_core::api::ClaudeCliStatusV2::Ready { .. }))
    }

    fn new(entry: MachineEntry) -> Machine {
        let address = shown_address(&entry);
        Machine {
            // Not its current state: the first update from `follow_machine` then finds it connecting (or connected,
            // which in a release build is often the case by now) and loads what a connected machine shows.
            state: MachineState::Checking,
            id: entry.id,
            kind: entry.kind,
            label: entry.label,
            address,
            claude: None,
            handle: entry.handle,
            projects: Vec::new(),
            projects_error: None,
            settings: None,
            models: HashMap::new(),
            watch: Arc::default(),
            open: true,
        }
    }

    pub fn client(&self) -> Option<Arc<MachineClient>> {
        self.state.client().cloned()
    }

    pub fn session(&self, id: &str) -> Option<&SessionSummary> {
        self.projects.iter().flat_map(|p| &p.sessions).find(|s| s.id == id)
    }
}

/// One sidebar row; indices point into `App::machines` and their projects.
#[derive(Clone, Debug)]
pub enum SideRow {
    Machine(usize),
    Project(usize, usize),
    New(usize, usize),
    Session(usize, usize, usize),
    More(usize, usize),
    /// A machine on the account that this app hasn't paired.
    Account(usize),
}

/// What the main pane shows for the selected session. A load answer for an older `attempt` changes nothing.
pub enum Timeline {
    Empty,
    Loading,
    Ready(Box<SessionTimeline>),
    Failed(String),
}

/// One row of the timeline's virtual list: a block, or a run of tool calls folded into one. Indices point into the
/// turns; keys are block ids, so rows keep their identity (height, expanded state) across updates.
#[derive(Clone, Debug)]
pub enum Row {
    Older,
    Block { t: usize, b: usize, key: String },
    Group { t: usize, start: usize, end: usize, key: String },
}

impl Row {
    pub fn key(&self) -> &str {
        match self {
            Row::Older => "older",
            Row::Block { key, .. } | Row::Group { key, .. } => key,
        }
    }
}

/// Which of the composer's pickers is open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Menu {
    Mode,
    Model,
    Effort,
}

/// A session not started yet: the composer's first message creates it in this project of the current machine.
pub struct Draft {
    pub project_id: String,
    pub name: String,
}

/// The folder picker for a new session in a folder that has none yet.
pub struct FolderPicker {
    pub machine: String,
    pub listing: Option<DirectoryListingV2>,
    pub loading: bool,
    pub error: Option<String>,
    pub hidden: bool,
    /// The path field: the folder shown, or one typed to go to.
    pub path: TextEdit,
}

/// The "Other" choice of a question, answered with its own text.
pub const OTHER: &str = "\u{1}other";

/// The choices made so far on a pending question, one entry per question asked.
#[derive(Default)]
pub struct QuestionDraft {
    pub selected: Vec<Vec<String>>,
    pub other: Vec<TextEdit>,
}

/// What each permission mode is called here, in the order the picker lists them.
pub const MODES: [(PermissionMode, &str); 6] = [
    (PermissionMode::Default, "Ask for permission"),
    (PermissionMode::AcceptEdits, "Accept edits"),
    (PermissionMode::Plan, "Plan"),
    (PermissionMode::Auto, "Auto"),
    (PermissionMode::DontAsk, "Don't ask"),
    (PermissionMode::BypassPermissions, "Bypass permissions"),
];

/// A subagent's turns, shown read-only in place of the session's. Its tool results, images and subagents are read
/// through the session's turn that started it (`turn_id`).
pub struct SubagentView {
    pub turn_id: String,
    pub agent_id: String,
    pub title: String,
    /// None while loading; kept while reloading.
    pub turns: Option<Result<Vec<TurnV2>, String>>,
}

/// The whole text of a tool call's result, read when the timeline's copy was cut.
pub enum FullResult {
    Loading,
    Ready(String),
    Failed(String),
}

/// The Add machine dialog: over SSH, or directly by address.
/// A machine waiting for its removal from the account to be confirmed, and then done.
pub struct Removing {
    /// A machine here (its id), or with `account`, one on the account not connected here (its machine id).
    pub id: String,
    pub account: bool,
    pub busy: bool,
    pub error: Option<String>,
}

pub struct AddMachine {
    pub direct: bool,
    pub destination: TextEdit,
    pub error: Option<String>,
}

pub struct App {
    pub handle: AppHandle<App>,
    pub core: Arc<Core>,
    pub machines: Vec<Machine>,
    /// The machine the main pane is about: the open session's, or one being set up.
    pub current: String,
    pub side_rows: Vec<SideRow>,
    pub selected: Option<String>,
    pub attempt: u64,
    /// The attempt the session stream follows; a stream for another one stops.
    pub watching: Arc<std::sync::atomic::AtomicU64>,
    pub timeline: Timeline,
    pub rows: Vec<Row>,
    pub loading_older: bool,
    pub expanded: HashSet<String>,
    pub diffs: HashMap<String, DiffState>,
    pub image_cache: Option<Arc<ImageCache>>,
    /// None until fetched.
    pub images: HashMap<String, Option<Image>>,
    pub composer: TextEdit,
    pub sending: bool,
    pub notice: Option<String>,
    pub sidebar: PaneState,
    pub menu: Option<Menu>,
    /// Requests answered and not yet gone from the session's state.
    pub answering: HashSet<String>,
    pub questions: HashMap<String, QuestionDraft>,
    pub draft: Option<Draft>,
    pub folder: Option<FolderPicker>,
    /// Takes edits meant for a field that is gone.
    pub spare: TextEdit,
    pub adding: Option<AddMachine>,
    /// The machine whose removal waits for confirmation.
    pub removing: Option<Removing>,
    /// The SSH host typed for the account machine shown, to connect to it.
    pub account_ssh: TextEdit,
    /// Chosen to set up Cotta on this Mac, which shows This Mac though its daemon isn't installed.
    pub use_this_mac: bool,
    pub account_error: Option<String>,
    /// The account's machines this app hasn't paired.
    pub account: Vec<AccountMachine>,
    /// The account machine the main pane shows, instead of the current machine.
    pub account_view: Option<String>,
    pub cloud: CloudState,
    pub update: cotta_core::update::UpdateState,
    /// Subagents opened from the session, innermost last; the main pane shows the last one.
    pub subagents: Vec<SubagentView>,
    /// Tool calls (by block key) showing their whole result rather than its head.
    pub whole: HashSet<String>,
    pub results: HashMap<String, FullResult>,
}

impl App {
    pub fn new(handle: AppHandle<App>, core: Arc<Core>) -> App {
        let core_cloud = core.directory.cloud().clone();
        let machines: Vec<Machine> = core.directory.entries().into_iter().map(Machine::new).collect();
        let mut app = App {
            handle,
            current: machines[0].id.clone(),
            machines,
            core,
            side_rows: Vec::new(),
            selected: None,
            attempt: 0,
            watching: Arc::default(),
            timeline: Timeline::Empty,
            rows: Vec::new(),
            loading_older: false,
            expanded: HashSet::new(),
            diffs: HashMap::new(),
            image_cache: None,
            images: HashMap::new(),
            composer: TextEdit::new(""),
            sending: false,
            notice: None,
            sidebar: PaneState::new(280.0).range(200.0, 480.0),
            menu: None,
            answering: HashSet::new(),
            questions: HashMap::new(),
            draft: None,
            folder: None,
            spare: TextEdit::new(""),
            adding: None,
            removing: None,
            account_ssh: TextEdit::new(""),
            use_this_mac: false,
            account_error: None,
            account: Vec::new(),
            account_view: None,
            cloud: core_cloud.state.borrow().clone(),
            update: cotta_core::update::UpdateState::Idle,
            subagents: Vec::new(),
            whole: HashSet::new(),
            results: HashMap::new(),
        };
        for machine in &app.machines {
            crate::bridge::follow_machine(&app, machine);
        }
        app.rebuild_side_rows();
        app
    }

    pub fn machine(&self, id: &str) -> Option<&Machine> {
        self.machines.iter().find(|m| m.id == id)
    }

    pub fn machine_mut(&mut self, id: &str) -> Option<&mut Machine> {
        self.machines.iter_mut().find(|m| m.id == id)
    }

    /// The current machine.
    pub fn here(&self) -> &Machine {
        self.machine(&self.current).unwrap_or(&self.machines[0])
    }

    /// The current machine's client, when connected.
    pub fn client(&self) -> Option<Arc<MachineClient>> {
        self.here().client()
    }

    pub fn act_on(&mut self, machine: &str, action: MachineAction) {
        if let Some(machine) = self.machine(machine) {
            machine.handle.act(action);
        }
    }

    /// The directory's list changed: machines added or removed.
    pub fn machines_listed(&mut self, entries: Vec<MachineEntry>) {
        self.machines.retain(|m| entries.iter().any(|e| e.id == m.id));
        for entry in entries {
            if let Some(machine) = self.machine_mut(&entry.id) {
                machine.address = shown_address(&entry);
                machine.label = entry.label;
            } else {
                let machine = Machine::new(entry);
                crate::bridge::follow_machine(self, &machine);
                self.machines.push(machine);
            }
        }
        if self.machine(&self.current).is_none() {
            self.focus(self.machines[0].id.clone());
        }
        self.rebuild_side_rows();
    }

    /// A machine's state changed.
    pub fn machine_changed(&mut self, id: &str, state: MachineState) {
        let current = self.current == id;
        let Some(machine) = self.machine_mut(id) else { return };
        let was_ready = machine.state.ready();
        let client_changed = match (machine.state.client(), state.client()) {
            (Some(a), Some(b)) => !Arc::ptr_eq(a, b),
            _ => false,
        };
        machine.state = state;
        if !machine.state.ready() {
            // Its stream ends with the connection; a new one starts once ready again.
            machine.watch.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        if machine.state.ready() && (!was_ready || client_changed) {
            let generation = machine.watch.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            machine.models.clear();
            crate::bridge::watch_machine(self, id, generation);
            crate::bridge::load_projects(self, id);
            crate::bridge::load_settings(self, id);
            crate::bridge::load_claude(self, id, false);
            if current && let Some(session) = self.selected.clone() {
                self.watch(session);
            }
        }
        self.rebuild_side_rows();
    }

    /// A session of the current machine.
    pub fn session(&self, id: &str) -> Option<&SessionSummary> {
        self.here().session(id)
    }

    /// This Mac without Cotta installed is not one of the account's machines: the app is only a way in to others,
    /// until the user chooses to use this Mac too.
    pub fn hidden(&self, machine: &Machine) -> bool {
        machine.kind == MachineKind::Local && matches!(machine.state, MachineState::NotInstalled { .. }) && !self.use_this_mac
    }

    /// Shows This Mac's setup, to install Cotta on it.
    pub fn use_this_mac(&mut self) {
        self.use_this_mac = true;
        self.adding = None;
        self.focus(cotta_core::directory::LOCAL_ID.to_owned());
        self.close_session();
        self.rebuild_side_rows();
    }

    pub fn rebuild_side_rows(&mut self) {
        let mut rows = Vec::new();
        for (m, machine) in self.machines.iter().enumerate() {
            if self.hidden(machine) {
                continue;
            }
            rows.push(SideRow::Machine(m));
            if !machine.open {
                continue;
            }
            for (p, project) in machine.projects.iter().enumerate() {
                rows.push(SideRow::Project(m, p));
                if project.open {
                    rows.push(SideRow::New(m, p));
                    rows.extend((0..project.sessions.len()).map(|s| SideRow::Session(m, p, s)));
                    if project.more.is_some() {
                        rows.push(SideRow::More(m, p));
                    }
                }
            }
        }
        rows.extend((0..self.account.len()).map(SideRow::Account));
        self.side_rows = rows;
    }

    pub fn account_listed(&mut self, machines: Vec<AccountMachine>) {
        self.account = machines;
        if self
            .account_view
            .as_ref()
            .is_some_and(|id| !self.account.iter().any(|m| &m.machine_id == id))
        {
            self.account_view = None;
        }
        self.rebuild_side_rows();
    }

    pub fn show_account_machine(&mut self, machine_id: String) {
        self.close_session();
        self.account_view = Some(machine_id);
        self.account_ssh = TextEdit::new("");
        self.account_error = None;
    }

    /// Pairs an account machine directly at the address it reported.
    pub fn pair_account_machine(&mut self, address: String) {
        match self.core.directory.add_direct(&address) {
            Ok(id) => {
                let entries = self.core.directory.entries();
                self.machines_listed(entries);
                self.focus(id);
                self.close_session();
            }
            Err(error) => self.notice = Some(error),
        }
    }

    /// The account's state changed; signed out, nothing stays open (the machines disconnect).
    pub fn cloud_changed(&mut self, state: CloudState) {
        if matches!(state, CloudState::SignedOut { .. }) && !matches!(self.cloud, CloudState::SignedOut { .. }) {
            self.close_session();
            self.adding = None;
            self.removing = None;
            self.folder = None;
        }
        self.cloud = state;
    }

    /// Clears the open session or new session.
    fn close_session(&mut self) {
        self.account_view = None;
        self.selected = None;
        self.draft = None;
        self.attempt += 1;
        self.watching.store(self.attempt, std::sync::atomic::Ordering::Relaxed);
        self.timeline = Timeline::Empty;
        self.rows.clear();
        self.menu = None;
        self.notice = None;
        self.subagents.clear();
        self.whole.clear();
        self.results.clear();
    }

    /// Makes `id` the current machine; the open session closes when it is another machine's.
    pub fn focus(&mut self, id: String) {
        if self.current != id {
            self.close_session();
            self.current = id;
        }
    }

    /// A machine's row: opens or closes it, and shows its setup while it isn't connected.
    pub fn machine_pressed(&mut self, id: String) {
        self.account_view = None;
        let ready = self.machine(&id).is_some_and(|m| m.state.ready());
        if let Some(machine) = self.machine_mut(&id) {
            machine.open = !machine.open || !ready;
        }
        if !ready {
            self.focus(id);
            self.close_session();
        }
        self.rebuild_side_rows();
    }

    pub fn select(&mut self, machine: String, session_id: String) {
        self.focus(machine);
        self.account_view = None;
        if self.selected.as_deref() == Some(session_id.as_str()) && matches!(self.timeline, Timeline::Ready(_)) {
            return;
        }
        self.selected = Some(session_id.clone());
        self.draft = None;
        self.menu = None;
        self.timeline = Timeline::Loading;
        self.expanded.clear();
        self.diffs.clear();
        self.rows.clear();
        self.notice = None;
        self.subagents.clear();
        self.whole.clear();
        self.results.clear();
        self.watch(session_id);
        self.session_models();
    }

    /// (Re)starts following the selected session: its newest page, then its events.
    pub fn watch(&mut self, session_id: String) {
        self.attempt += 1;
        self.watching.store(self.attempt, std::sync::atomic::Ordering::Relaxed);
        crate::bridge::watch_session(self, session_id, self.attempt);
    }

    /// The turns the main pane shows: the open subagent's, else the session's.
    pub fn turns(&self) -> &[TurnV2] {
        if let Some(view) = self.subagents.last() {
            return match &view.turns {
                Some(Ok(turns)) => turns,
                _ => &[],
            };
        }
        match &self.timeline {
            Timeline::Ready(timeline) => &timeline.turns,
            _ => &[],
        }
    }

    /// Shows a subagent's turns; `turn_id` is the session's turn it ran in.
    pub fn open_subagent(&mut self, turn_id: String, agent_id: String, title: String) {
        let Some(session) = self.selected.clone() else { return };
        // A subagent's own subagents belong to the same turn of the session.
        let turn_id = self.subagents.first().map_or(turn_id, |v| v.turn_id.clone());
        self.subagents.push(SubagentView {
            turn_id: turn_id.clone(),
            agent_id: agent_id.clone(),
            title,
            turns: None,
        });
        crate::bridge::load_subagent(self, session, turn_id, agent_id);
        self.rebuild_rows();
    }

    /// Back to the subagent that opened this one, or to the session.
    pub fn close_subagent(&mut self) {
        self.subagents.pop();
        self.request_images();
        self.rebuild_rows();
    }

    pub fn subagent_loaded(&mut self, agent_id: &str, turns: Result<Vec<TurnV2>, String>) {
        let Some(view) = self.subagents.iter_mut().find(|v| v.agent_id == agent_id) else {
            return;
        };
        // A failed reload keeps what was shown.
        if turns.is_ok() || !matches!(view.turns, Some(Ok(_))) {
            view.turns = Some(turns);
        }
        self.request_images();
        self.rebuild_rows();
    }

    /// The session's subagents changed: the one shown is read again.
    pub fn subagents_changed(&mut self, session_id: &str) {
        if self.selected.as_deref() != Some(session_id) {
            return;
        }
        if let Some(view) = self.subagents.last() {
            let (turn, agent) = (view.turn_id.clone(), view.agent_id.clone());
            crate::bridge::load_subagent(self, session_id.to_owned(), turn, agent);
        }
    }

    /// Shows a tool call's whole result; one the timeline cut is read from the machine.
    pub fn show_whole_result(&mut self, key: &str, turn_id: &str, tool_use_id: &str, cut: bool) {
        self.whole.insert(key.to_owned());
        if cut
            && !matches!(self.results.get(key), Some(FullResult::Ready(_) | FullResult::Loading))
            && let Some(session) = self.selected.clone()
        {
            self.results.insert(key.to_owned(), FullResult::Loading);
            crate::bridge::load_tool_result(self, session, turn_id.to_owned(), tool_use_id.to_owned(), key.to_owned());
        }
    }

    pub fn timeline_loaded(&mut self, timeline: SessionTimeline) {
        // A session just created is not in the lists read before its transcript was written.
        if self.session(&timeline.session_id).is_none() {
            let current = self.current.clone();
            crate::bridge::load_projects(self, &current);
        }
        self.timeline = Timeline::Ready(Box::new(timeline));
        self.request_images();
        self.rebuild_rows();
    }

    pub fn older_loaded(&mut self, page: cotta_core::api::SessionTimelineV2) {
        self.loading_older = false;
        if let Timeline::Ready(timeline) = &mut self.timeline {
            timeline.prepend(page);
        }
        self.request_images();
        self.rebuild_rows();
    }

    pub fn event(&mut self, event: cotta_core::api::SessionEventV2) {
        let Timeline::Ready(timeline) = &mut self.timeline else { return };
        match timeline.apply(event) {
            Change::None | Change::State => {}
            Change::Turn(_) => {
                self.request_images();
                self.rebuild_rows();
            }
            Change::Reload => {
                if let Some(id) = self.selected.clone() {
                    self.watch(id);
                }
            }
        }
    }

    fn request_images(&mut self) {
        let Some(cache) = self.image_cache.clone() else { return };
        let Some(client) = self.client() else {
            return;
        };
        let Some(session) = self.selected.clone() else { return };
        let mut wanted = Vec::new();
        for turn in self.turns() {
            for block in &turn.blocks {
                let refs = match block {
                    TimelineBlockV2::UserMessage { images, .. } => images.as_slice(),
                    TimelineBlockV2::ToolCall { result: Some(result), .. } => result.images.as_slice(),
                    _ => &[],
                };
                wanted.extend(
                    refs.iter()
                        .filter(|r| !self.images.contains_key(&r.image_id))
                        .map(|r| r.image_id.clone()),
                );
            }
        }
        for id in wanted {
            // Fetched off the UI thread, decoded on the cache's worker; drawn once it lands.
            self.images.insert(id.clone(), None);
            let agent = self.subagents.last().map(|v| v.agent_id.clone());
            crate::bridge::fetch_image(self, client.clone(), cache.clone(), session.clone(), id, agent);
        }
    }

    /// Flattens turns into rows: consecutive tool calls fold into one group row; an open group lists its calls.
    pub fn rebuild_rows(&mut self) {
        let mut rows = Vec::new();
        if let Timeline::Ready(timeline) = &self.timeline
            && timeline.older.is_some()
            && self.subagents.is_empty()
        {
            rows.push(Row::Older);
        }
        for (t, turn) in self.turns().iter().enumerate() {
            let mut b = 0;
            while b < turn.blocks.len() {
                let end = (b..turn.blocks.len())
                    .find(|&i| !matches!(turn.blocks[i], TimelineBlockV2::ToolCall { .. }))
                    .unwrap_or(turn.blocks.len());
                if end - b >= 2 {
                    let key = format!("g:{}", block_id(&turn.blocks[b]));
                    let open = self.expanded.contains(&key);
                    rows.push(Row::Group { t, start: b, end, key });
                    if open {
                        rows.extend((b..end).map(|i| Row::Block {
                            t,
                            b: i,
                            key: block_id(&turn.blocks[i]).to_owned(),
                        }));
                    }
                    b = end;
                } else {
                    let id = block_id(&turn.blocks[b]);
                    let key = if id.is_empty() {
                        format!("{}:{b}", turn.turn_id)
                    } else {
                        id.to_owned()
                    };
                    rows.push(Row::Block { t, b, key });
                    b += 1;
                }
            }
        }
        self.rows = rows;
    }

    pub fn toggle(&mut self, key: &str, tx: &mut Tx) {
        if !self.expanded.remove(key) {
            self.expanded.insert(key.to_owned());
            self.ensure_diff(key);
        }
        tx.motion(rune::tok::motion::SNAPPY);
        self.rebuild_rows();
    }

    fn ensure_diff(&mut self, key: &str) {
        if self.diffs.contains_key(key) {
            return;
        }
        let mutation = self.turns().iter().flat_map(|t| &t.blocks).find_map(|b| match b {
            TimelineBlockV2::ToolCall {
                id,
                file_mutation: Some(m),
                ..
            } if id == key => Some(m.clone()),
            _ => None,
        });
        let Some(m) = mutation else { return };
        let files = if m.hunks.is_empty() {
            m.content
                .as_deref()
                .map(|content| vec![FileDiff::from_texts(&m.path, "", content)])
                .unwrap_or_default()
        } else {
            let mut patch = format!("--- a/{0}\n+++ b/{0}\n", m.path);
            for h in &m.hunks {
                patch.push_str(&format!(
                    "@@ -{},{} +{},{} @@\n",
                    h.old_start, h.old_lines, h.new_start, h.new_lines
                ));
                for line in &h.lines {
                    patch.push_str(line);
                    patch.push('\n');
                }
            }
            rune_kit::diff::parse(&patch)
        };
        if !files.is_empty() {
            self.diffs.insert(key.to_owned(), DiffState::new(files));
        }
    }

    pub fn send(&mut self) {
        let text = self.composer.text.trim().to_owned();
        if let Some(draft) = &self.draft {
            let Some(client) = self.client() else {
                return;
            };
            if text.is_empty() || self.sending {
                return;
            }
            self.sending = true;
            self.notice = None;
            crate::bridge::create_session(self, client, draft.project_id.clone(), text);
            return;
        }
        let (Some(session), Some(client)) = (self.selected.clone(), self.client()) else {
            return;
        };
        if text.is_empty() || self.sending {
            return;
        }
        self.sending = true;
        self.notice = None;
        crate::bridge::send_turn(self, client, session, text);
    }

    pub fn interrupt(&mut self) {
        let (Some(session), Some(client)) = (self.selected.clone(), self.client()) else {
            return;
        };
        crate::bridge::interrupt(self, client, session);
    }

    pub fn busy(&self) -> bool {
        use cotta_core::api::SessionStateV2Phase::*;
        matches!(&self.timeline, Timeline::Ready(t) if matches!(t.state.phase, Busy | Waiting))
    }
}

impl App {
    fn selected_project(&self) -> Option<String> {
        self.selected
            .as_deref()
            .and_then(|id| self.session(id))
            .map(|s| s.project_id.clone())
    }

    /// A session's new summary and state, after a change on the current machine.
    pub fn session_updated(&mut self, detail: SessionDetailV2) {
        let current = self.current.clone();
        self.session_changed(&current, detail);
    }

    fn session_changed(&mut self, machine: &str, detail: SessionDetailV2) {
        let current = self.current == machine;
        let Some(machine) = self.machine_mut(machine) else { return };
        for project in &mut machine.projects {
            if let Some(session) = project.sessions.iter_mut().find(|s| s.id == detail.session.id) {
                *session = detail.session.clone();
            }
        }
        if current
            && let Timeline::Ready(timeline) = &mut self.timeline
            && timeline.session_id == detail.session.id
        {
            timeline.state = detail.state;
        }
    }

    pub fn pending(&self) -> &[PendingApproval] {
        match &self.timeline {
            Timeline::Ready(timeline) => &timeline.state.pending_approvals,
            _ => &[],
        }
    }

    /// The models the selected session can use (loaded on first ask).
    pub fn session_models(&mut self) {
        if let Some(project) = self.selected_project() {
            crate::bridge::load_models(self, project);
        }
    }

    pub fn models_for_selected(&self) -> &[ModelCatalogItem] {
        self.selected_project()
            .and_then(|p| self.here().models.get(&p))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// The session's mode, model and effort, the machine's defaults where it has none of its own.
    pub fn turn_options(&self) -> (Option<String>, Option<String>, Option<String>) {
        let Timeline::Ready(timeline) = &self.timeline else {
            return (None, None, None);
        };
        let own = &timeline.state.turn_options;
        let defaults = self.here().settings.as_ref();
        (
            own.permission_mode
                .clone()
                .or_else(|| defaults.map(|d| d.default_permission_mode.to_string())),
            own.model.clone().or_else(|| defaults.and_then(|d| d.default_model.clone())),
            own.effort
                .clone()
                .or_else(|| defaults.and_then(|d| d.default_effort.map(|e| e.to_string()))),
        )
    }

    /// The catalog entry for a model name, by its value or the model it resolves to.
    pub fn model_item<'a>(models: &'a [ModelCatalogItem], name: Option<&str>) -> Option<&'a ModelCatalogItem> {
        let name = name?;
        models
            .iter()
            .find(|m| m.value == name)
            .or_else(|| models.iter().find(|m| m.resolved_model.as_deref() == Some(name)))
    }

    fn patch(&mut self, patch: serde_json::Value, apply: impl FnOnce(&mut cotta_core::api::SessionStateV2TurnOptions)) {
        self.menu = None;
        let Some(session) = self.selected.clone() else { return };
        // Shown at once; the daemon's answer replaces it.
        if let Timeline::Ready(timeline) = &mut self.timeline {
            apply(&mut timeline.state.turn_options);
        }
        crate::bridge::patch_session(self, session, patch);
    }

    pub fn set_mode(&mut self, mode: PermissionMode) {
        let value = mode.to_string();
        self.patch(json!({ "permissionMode": value }), |o| o.permission_mode = Some(value.clone()));
    }

    /// Model and effort change together; an effort the new model doesn't offer goes back to its default.
    pub fn set_model(&mut self, value: String) {
        let (_, _, effort) = self.turn_options();
        let levels = Self::model_item(self.models_for_selected(), Some(&value))
            .map(|m| m.supported_effort_levels.iter().map(|l| l.to_string()).collect::<Vec<_>>())
            .unwrap_or_default();
        let effort = effort.filter(|e| levels.contains(e));
        self.patch(json!({ "model": value, "effort": effort }), |o| {
            o.model = Some(value.clone());
            o.effort = effort.clone();
        });
    }

    pub fn set_effort(&mut self, effort: EffortLevel) {
        let (_, model, _) = self.turn_options();
        let value = effort.to_string();
        self.patch(json!({ "model": model, "effort": value }), |o| {
            o.model = model.clone();
            o.effort = Some(value.clone());
        });
    }

    /// Answers a permission request: `allow`, `allow_suggestion` or `deny`.
    pub fn decide(&mut self, request_id: &str, decision: &str) {
        let Some(session) = self.selected.clone() else { return };
        if !self.answering.insert(request_id.to_owned()) {
            return;
        }
        crate::bridge::answer(self, session, request_id.to_owned(), false, json!({ "decision": decision }));
    }

    /// The questions a pending AskUserQuestion request asks.
    pub fn questions_of(request: &PendingApproval) -> Vec<QuestionItem> {
        request
            .input
            .get("questions")
            .and_then(|q| serde_json::from_value(q.clone()).ok())
            .unwrap_or_default()
    }

    fn question_draft(&mut self, request_id: &str, count: usize) -> &mut QuestionDraft {
        let draft = self.questions.entry(request_id.to_owned()).or_default();
        draft.selected.resize_with(count.max(draft.selected.len()), Vec::new);
        draft.other.resize_with(count.max(draft.other.len()), || TextEdit::new(""));
        draft
    }

    pub fn other_edit(&mut self, request_id: &str, index: usize) -> &mut TextEdit {
        &mut self.question_draft(request_id, index + 1).other[index]
    }

    pub fn choose(&mut self, request_id: &str, index: usize, label: &str, multi: bool) {
        let selected = &mut self.question_draft(request_id, index + 1).selected[index];
        if !multi {
            *selected = vec![label.to_owned()];
        } else if let Some(at) = selected.iter().position(|l| l == label) {
            selected.remove(at);
        } else {
            selected.push(label.to_owned());
        }
    }

    /// Every question has a choice, and an "Other" choice has its text.
    pub fn question_complete(&self, request_id: &str, count: usize) -> bool {
        let Some(draft) = self.questions.get(request_id) else {
            return count == 0;
        };
        (0..count).all(|i| {
            let selected = draft.selected.get(i).map(Vec::as_slice).unwrap_or(&[]);
            !selected.is_empty() && (!selected.iter().any(|l| l == OTHER) || draft.other.get(i).is_some_and(|t| !t.text.trim().is_empty()))
        })
    }

    pub fn answer_questions(&mut self, request: &PendingApproval, cancel: bool) {
        let Some(session) = self.selected.clone() else { return };
        let questions = Self::questions_of(request);
        if !cancel && !self.question_complete(&request.request_id, questions.len()) {
            return;
        }
        if !self.answering.insert(request.request_id.clone()) {
            return;
        }
        let body = if cancel {
            json!({ "behavior": "cancelled", "toolUseID": request.tool_use_id })
        } else {
            let draft = self.question_draft(&request.request_id, questions.len());
            let answers: serde_json::Map<String, serde_json::Value> = questions
                .iter()
                .enumerate()
                .map(|(i, q)| {
                    let text = draft.selected[i]
                        .iter()
                        .map(|l| {
                            if l == OTHER {
                                draft.other[i].text.trim().to_owned()
                            } else {
                                l.clone()
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(", ");
                    (q.question.clone(), json!(text))
                })
                .collect();
            json!({ "behavior": "completed", "toolUseID": request.tool_use_id, "answers": answers })
        };
        crate::bridge::answer(self, session, request.request_id.clone(), true, body);
    }

    /// Opens the composer for a new session in a project.
    pub fn new_session(&mut self, machine: String, project_id: String, name: String) {
        self.focus(machine);
        self.close_session();
        self.draft = Some(Draft { project_id, name });
    }

    /// The folder picker, for the current machine (or the first connected one).
    pub fn open_folder_picker(&mut self) {
        // Sessions start only where Claude Code is installed.
        let usable = |m: &Machine| m.state.ready() && !m.without_claude();
        let machine = if usable(self.here()) {
            self.current.clone()
        } else {
            match self.machines.iter().find(|m| usable(m)) {
                Some(m) => m.id.clone(),
                None => return,
            }
        };
        self.folder = Some(FolderPicker {
            machine,
            listing: None,
            loading: true,
            error: None,
            hidden: false,
            path: TextEdit::new(""),
        });
        crate::bridge::list_directory(self, None);
    }

    pub fn browse(&mut self, path: String) {
        if let Some(picker) = &mut self.folder {
            picker.loading = true;
        }
        crate::bridge::list_directory(self, Some(path));
    }

    /// Goes to the folder typed in the path field.
    pub fn browse_typed(&mut self) {
        let Some(path) = self.folder.as_ref().map(|p| p.path.text.trim().to_owned()) else {
            return;
        };
        if !path.is_empty() {
            self.browse(path);
        }
    }

    /// Starts a new session in the folder the picker shows.
    pub fn use_folder(&mut self) {
        let Some(listing) = self
            .folder
            .as_ref()
            .filter(|p| p.error.is_none() && !p.loading)
            .and_then(|p| p.listing.as_ref())
            .filter(|l| l.usable)
        else {
            return;
        };
        let name = listing.path.rsplit('/').find(|p| !p.is_empty()).unwrap_or("/").to_owned();
        let project_id = listing.project_id.clone();
        let machine = self.folder.take().map(|p| p.machine).unwrap_or_default();
        self.new_session(machine, project_id, name);
    }
}

impl App {
    /// A project's newest sessions, re-read: they replace the ones at the top, and sessions loaded further down stay.
    /// False when the project isn't in the list.
    pub fn project_page(&mut self, machine: &str, project_id: &str, list: cotta_core::api::SessionListV2) -> bool {
        let Some(machine) = self.machine_mut(machine) else { return true };
        let Some(project) = machine.projects.iter_mut().find(|p| p.summary.id == project_id) else {
            return false;
        };
        if let Some(summary) = list.project {
            project.summary = summary;
        }
        let fresh: HashSet<String> = list.items.iter().map(|s| s.id.clone()).collect();
        let older: Vec<SessionSummary> = project.sessions.drain(..).filter(|s| !fresh.contains(&s.id)).collect();
        let had_more = project.more.is_some() || !older.is_empty();
        project.sessions = list.items;
        if had_more && list.next_cursor.is_some() {
            project.sessions.extend(older);
        } else {
            project.more = list.next_cursor;
        }
        true
    }

    /// A session's new summary from the machine. A session new to the list goes to the top of its project; false when
    /// that project isn't in the list.
    pub fn session_seen(&mut self, machine_id: &str, detail: SessionDetailV2) -> bool {
        let Some(machine) = self.machine_mut(machine_id) else { return true };
        if machine.session(&detail.session.id).is_none() {
            let Some(project) = machine.projects.iter_mut().find(|p| p.summary.id == detail.session.project_id) else {
                return false;
            };
            project.sessions.insert(0, detail.session.clone());
        }
        self.session_changed(machine_id, detail);
        true
    }

    pub fn session_removed(&mut self, machine_id: &str, project_id: &str, session_id: &str) {
        let Some(machine) = self.machine_mut(machine_id) else { return };
        if let Some(project) = machine.projects.iter_mut().find(|p| p.summary.id == project_id) {
            project.sessions.retain(|s| s.id != session_id);
        }
        if self.current == machine_id && self.selected.as_deref() == Some(session_id) {
            self.close_session();
        }
    }

    pub fn open_add_machine(&mut self) {
        self.adding = Some(AddMachine {
            direct: false,
            destination: TextEdit::new(""),
            error: None,
        });
    }

    /// Adds the SSH machine typed in the dialog and shows its setup.
    pub fn add_machine(&mut self) {
        let Some(adding) = &mut self.adding else { return };
        let added = if adding.direct {
            self.core.directory.add_direct(&adding.destination.text)
        } else {
            self.core.directory.add_ssh(&adding.destination.text)
        };
        match added {
            Ok(id) => {
                self.adding = None;
                let entries = self.core.directory.entries();
                self.machines_listed(entries);
                self.focus(id);
                self.close_session();
            }
            Err(error) => adding.error = Some(error),
        }
    }

    pub fn ask_remove(&mut self, id: String, account: bool) {
        self.removing = Some(Removing {
            id,
            account,
            busy: false,
            error: None,
        });
    }

    /// Removes the machine from the account (and forgets it here); the dialog stays open with what went wrong.
    pub fn remove_machine(&mut self) {
        let Some(removing) = &mut self.removing else { return };
        if removing.busy {
            return;
        }
        removing.busy = true;
        removing.error = None;
        let (handle, id) = (self.handle.clone(), removing.id.clone());
        let done = move |result: Result<(), String>| {
            handle.update(move |s, _| match result {
                Ok(()) => {
                    if s.account_view.as_deref() == Some(id.as_str()) {
                        s.account_view = None;
                    }
                    s.removing = None;
                }
                Err(error) => {
                    if let Some(removing) = &mut s.removing {
                        removing.busy = false;
                        removing.error = Some(error);
                    }
                }
            });
        };
        if removing.account {
            self.core.directory.remove_account_machine(&removing.id, done);
        } else {
            self.core.directory.remove(&removing.id, done);
        }
    }

    /// Connects to the account machine shown over SSH: it is added, and matched to the account once it connects.
    pub fn connect_account_machine(&mut self) {
        match self.core.directory.add_ssh(&self.account_ssh.text) {
            Ok(id) => {
                let entries = self.core.directory.entries();
                self.machines_listed(entries);
                self.focus(id);
                self.close_session();
            }
            Err(error) => self.account_error = Some(error),
        }
    }
}
