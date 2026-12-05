//! The app's state: the machine, its projects and sessions, and the open session's timeline.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use cotta_core::api::{
    DirectoryListingV2, EffortLevel, ModelCatalogItem, PendingApproval, PermissionMode, ProjectSummary, QuestionItem, SessionDetailV2,
    SessionSummary, SettingsV2, TimelineBlockV2, TurnV2,
};
use cotta_core::local::MachineHandle;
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

/// One sidebar row.
#[derive(Clone, Debug)]
pub enum SideRow {
    Project(usize),
    New(usize),
    Session(usize, usize),
    More(usize),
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

/// A session not started yet: the composer's first message creates it in this project.
pub struct Draft {
    pub project_id: String,
    pub name: String,
}

/// The folder picker for a new session in a folder that has none yet.
pub struct FolderPicker {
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

pub struct App {
    pub handle: AppHandle<App>,
    pub core: Arc<Core>,
    pub machine: MachineHandle,
    pub machine_state: MachineState,
    pub projects: Vec<Project>,
    pub projects_error: Option<String>,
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
    pub settings: Option<SettingsV2>,
    /// Models by project; empty while loading.
    pub models: HashMap<String, Vec<ModelCatalogItem>>,
    pub menu: Option<Menu>,
    /// Requests answered and not yet gone from the session's state.
    pub answering: HashSet<String>,
    pub questions: HashMap<String, QuestionDraft>,
    pub draft: Option<Draft>,
    pub folder: Option<FolderPicker>,
    /// Takes edits meant for a field that is gone.
    pub spare: TextEdit,
    /// The machine events stream follows this generation; a stream for an older one stops.
    pub machine_watch: Arc<std::sync::atomic::AtomicU64>,
}

impl App {
    pub fn new(handle: AppHandle<App>, core: Arc<Core>) -> App {
        let machine = core.local.clone();
        App {
            handle,
            machine_state: machine.current(),
            machine,
            core,
            projects: Vec::new(),
            projects_error: None,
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
            settings: None,
            models: HashMap::new(),
            menu: None,
            answering: HashSet::new(),
            questions: HashMap::new(),
            draft: None,
            folder: None,
            spare: TextEdit::new(""),
            machine_watch: Arc::default(),
        }
    }

    pub fn act(&mut self, action: MachineAction) {
        self.machine.act(action);
    }

    /// The machine's state changed.
    pub fn machine_changed(&mut self, state: MachineState) {
        let was_ready = self.machine_state.ready();
        let client_changed = match (self.machine_state.client(), state.client()) {
            (Some(a), Some(b)) => !Arc::ptr_eq(a, b),
            _ => false,
        };
        self.machine_state = state;
        if !self.machine_state.ready() {
            // Its stream ends with the connection; a new one starts once ready again.
            self.machine_watch.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
        if self.machine_state.ready() && (!was_ready || client_changed) {
            let generation = self.machine_watch.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            crate::bridge::watch_machine(self, generation);
            crate::bridge::load_projects(self);
            crate::bridge::load_settings(self);
            self.models.clear();
            if let Some(id) = self.selected.clone() {
                self.watch(id);
            }
        }
    }

    pub fn session(&self, id: &str) -> Option<&SessionSummary> {
        self.projects.iter().flat_map(|p| &p.sessions).find(|s| s.id == id)
    }

    pub fn rebuild_side_rows(&mut self) {
        let mut rows = Vec::new();
        for (p, project) in self.projects.iter().enumerate() {
            rows.push(SideRow::Project(p));
            if project.open {
                rows.push(SideRow::New(p));
                rows.extend((0..project.sessions.len()).map(|s| SideRow::Session(p, s)));
                if project.more.is_some() {
                    rows.push(SideRow::More(p));
                }
            }
        }
        self.side_rows = rows;
    }

    pub fn select(&mut self, session_id: String) {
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
        self.watch(session_id);
        self.session_models();
    }

    /// (Re)starts following the selected session: its newest page, then its events.
    pub fn watch(&mut self, session_id: String) {
        self.attempt += 1;
        self.watching.store(self.attempt, std::sync::atomic::Ordering::Relaxed);
        crate::bridge::watch_session(self, session_id, self.attempt);
    }

    pub fn turns(&self) -> &[TurnV2] {
        match &self.timeline {
            Timeline::Ready(timeline) => &timeline.turns,
            _ => &[],
        }
    }

    pub fn timeline_loaded(&mut self, timeline: SessionTimeline) {
        // A session just created is not in the lists read before its transcript was written.
        if self.session(&timeline.session_id).is_none() {
            crate::bridge::load_projects(self);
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
        let Some(client) = self.machine_state.client().cloned() else {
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
            crate::bridge::fetch_image(self, client.clone(), cache.clone(), session.clone(), id);
        }
    }

    /// Flattens turns into rows: consecutive tool calls fold into one group row; an open group lists its calls.
    pub fn rebuild_rows(&mut self) {
        let mut rows = Vec::new();
        if let Timeline::Ready(timeline) = &self.timeline
            && timeline.older.is_some()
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
            let Some(client) = self.machine_state.client().cloned() else {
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
        let (Some(session), Some(client)) = (self.selected.clone(), self.machine_state.client().cloned()) else {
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
        let (Some(session), Some(client)) = (self.selected.clone(), self.machine_state.client().cloned()) else {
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

    /// The session's new summary and state, after a change.
    pub fn session_updated(&mut self, detail: SessionDetailV2) {
        for project in &mut self.projects {
            if let Some(session) = project.sessions.iter_mut().find(|s| s.id == detail.session.id) {
                *session = detail.session.clone();
            }
        }
        if let Timeline::Ready(timeline) = &mut self.timeline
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
            .and_then(|p| self.models.get(&p))
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// The session's mode, model and effort, the machine's defaults where it has none of its own.
    pub fn turn_options(&self) -> (Option<String>, Option<String>, Option<String>) {
        let Timeline::Ready(timeline) = &self.timeline else {
            return (None, None, None);
        };
        let own = &timeline.state.turn_options;
        let defaults = self.settings.as_ref();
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
    pub fn new_session(&mut self, project_id: String, name: String) {
        self.selected = None;
        self.attempt += 1;
        self.watching.store(self.attempt, std::sync::atomic::Ordering::Relaxed);
        self.timeline = Timeline::Empty;
        self.rows.clear();
        self.menu = None;
        self.notice = None;
        self.draft = Some(Draft { project_id, name });
    }

    pub fn open_folder_picker(&mut self) {
        self.folder = Some(FolderPicker {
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
        self.folder = None;
        self.new_session(project_id, name);
    }
}

impl App {
    /// A project's newest sessions, re-read: they replace the ones at the top, and sessions loaded further down stay.
    /// False when the project isn't in the list.
    pub fn project_page(&mut self, project_id: &str, list: cotta_core::api::SessionListV2) -> bool {
        let Some(project) = self.projects.iter_mut().find(|p| p.summary.id == project_id) else {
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
    pub fn session_seen(&mut self, detail: SessionDetailV2) -> bool {
        let known = self.session(&detail.session.id).is_some();
        if !known {
            let Some(project) = self.projects.iter_mut().find(|p| p.summary.id == detail.session.project_id) else {
                return false;
            };
            project.sessions.insert(0, detail.session.clone());
        }
        self.session_updated(detail);
        true
    }

    pub fn session_removed(&mut self, project_id: &str, session_id: &str) {
        if let Some(project) = self.projects.iter_mut().find(|p| p.summary.id == project_id) {
            project.sessions.retain(|s| s.id != session_id);
        }
        if self.selected.as_deref() == Some(session_id) {
            self.selected = None;
            self.attempt += 1;
            self.watching.store(self.attempt, std::sync::atomic::Ordering::Relaxed);
            self.timeline = Timeline::Empty;
            self.rows.clear();
        }
    }
}
