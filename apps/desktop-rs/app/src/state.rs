//! The app's state: the machine, its projects and sessions, and the open session's timeline.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use cotta_core::api::{ProjectSummary, SessionSummary, TimelineBlockV2, TurnV2};
use cotta_core::local::MachineHandle;
use cotta_core::state::{MachineAction, MachineState};
use cotta_core::timeline::{Change, SessionTimeline, block_id};
use rune::{AppHandle, Image, ImageCache, TextEdit, Tx};
use rune_kit::diff::{DiffState, FileDiff};
use rune_kit::shell::PaneState;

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
        if self.machine_state.ready() && (!was_ready || client_changed) {
            crate::bridge::load_projects(self);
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
        self.timeline = Timeline::Loading;
        self.expanded.clear();
        self.diffs.clear();
        self.rows.clear();
        self.notice = None;
        self.watch(session_id);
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
