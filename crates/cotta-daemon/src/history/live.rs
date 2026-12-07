//! Followers: the sessions apps are watching, kept current as their transcripts grow (daemon-api.md §3.4.1). A
//! follower holds the session's timeline, reads what is appended, and numbers the events it makes: `seq` is
//! `<epoch>-<n>`, the epoch telling one follower from the next, so a client resumes (`Last-Event-ID`) only from events
//! this follower still has; otherwise it gets a `reset` and reads the timeline again. The transcript makes the
//! timeline's events; the runtime adds the session's state, whether its latest turn runs, and the text Claude Code is
//! streaming (a provisional block, replaced by the transcript's once its line is written).
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cotta_protocol::sessions::SessionState;
use cotta_protocol::timeline::{Block, BlockContent, TimelineEvent, Turn};
use tokio::sync::broadcast;

use super::{Timeline, parse_lines, parse_with_offsets};

/// How often a followed transcript is looked at when file changes cannot be watched.
pub const POLL_INTERVAL: Duration = Duration::from_millis(250);
/// When they are: in case one went unseen.
pub const WATCHED_POLL_INTERVAL: Duration = Duration::from_secs(2);
/// A follower nobody listens to is let go after this long.
pub const IDLE_LIMIT: Duration = Duration::from_secs(60);
/// The events kept for clients that reconnect.
const BUFFER: usize = 2000;
/// The bytes compared to tell a file that grew from one that was written anew.
const HEAD: usize = 4096;

pub type Numbered = (u64, Arc<TimelineEvent>);

pub struct Follower {
    pub epoch: u64,
    path: PathBuf,
    seq: u64,
    /// The bytes read, up to the last complete line.
    consumed: u64,
    head: Vec<u8>,
    timeline: Timeline,
    /// The runtime says the latest turn runs.
    running: bool,
    /// The block Claude Code is streaming, in its turn, until the transcript has it.
    streaming: Option<(String, Block)>,
    buffer: VecDeque<Numbered>,
    sender: broadcast::Sender<Numbered>,
}

/// Where a client resumes from.
pub enum Resume {
    /// The events after its `seq` (none if it is current).
    Replay(Vec<Numbered>),
    /// Its `seq` is not this follower's, or is too old: it reads the timeline again.
    Reset,
}

impl Follower {
    /// A follower of the transcript at `path`; a new session's, not written yet, starts empty.
    fn load(path: PathBuf, epoch: u64, running: bool) -> std::io::Result<Follower> {
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error),
        };
        let (_, consumed) = parse_with_offsets(&bytes, 0);
        let lines = parse_lines(&bytes[..consumed as usize]);
        let mut timeline = Timeline::new(&lines);
        timeline.set_running(running);
        Ok(Follower {
            epoch,
            path,
            seq: 0,
            consumed,
            head: bytes[..bytes.len().min(HEAD)].to_vec(),
            timeline,
            running,
            streaming: None,
            buffer: VecDeque::new(),
            sender: broadcast::channel(BUFFER).0,
        })
    }

    /// The block being streamed, with its turn, while the transcript does not have it yet.
    pub fn streaming(&self) -> Option<&(String, Block)> {
        self.streaming.as_ref()
    }

    fn set_running(&mut self, running: bool) {
        self.running = running;
        for event in self.timeline.set_running(running) {
            self.emit(event);
        }
    }

    /// A block Claude Code started streaming: shown at once, its text following as deltas.
    fn stream_block(&mut self, turn_id: String, block: Block) {
        self.streaming = Some((turn_id.clone(), block.clone()));
        self.emit(TimelineEvent::Block { turn_id, block });
    }

    fn stream_delta(&mut self, block_id: &str, append: &str) {
        let Some((turn_id, block)) = self.streaming.as_mut().filter(|(_, b)| b.id == block_id) else {
            return;
        };
        match &mut block.content {
            BlockContent::AssistantText { text, .. } => text.push_str(append),
            BlockContent::Thinking { text, .. } => text.get_or_insert_with(String::new).push_str(append),
            _ => return,
        }
        let event = TimelineEvent::BlockDelta {
            turn_id: turn_id.clone(),
            block_id: block_id.to_owned(),
            append: append.to_owned(),
        };
        self.emit(event);
    }

    pub fn seq(&self) -> String {
        format!("{}-{}", self.epoch, self.seq)
    }

    /// The number of the latest event.
    pub fn latest(&self) -> u64 {
        self.seq
    }

    pub fn turns(&self) -> &[Turn] {
        self.timeline.turns()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Numbered> {
        self.sender.subscribe()
    }

    /// The events after `last_event_id`, or a reset when this follower cannot give them. The id is one of its own
    /// (`<epoch>-<n>`), or the `seq` of a page read from the index (`o<bytes>`): current if this follower has read
    /// exactly that far, since then no line came in between.
    pub fn resume(&self, last_event_id: Option<&str>) -> Resume {
        let Some(id) = last_event_id else {
            return Resume::Replay(Vec::new());
        };
        if let Some(bytes) = id.strip_prefix('o') {
            return match bytes.parse::<u64>() {
                Ok(bytes) if bytes == self.consumed => Resume::Replay(Vec::new()),
                _ => Resume::Reset,
            };
        }
        let parsed = id
            .split_once('-')
            .and_then(|(e, n)| Some((e.parse::<u64>().ok()?, n.parse::<u64>().ok()?)));
        let Some((epoch, n)) = parsed.filter(|(epoch, n)| *epoch == self.epoch && *n <= self.seq) else {
            return Resume::Reset;
        };
        let _ = epoch;
        if n == self.seq {
            return Resume::Replay(Vec::new());
        }
        match self.buffer.front() {
            Some((first, _)) if *first <= n + 1 => Resume::Replay(self.buffer.iter().filter(|(s, _)| *s > n).cloned().collect()),
            _ => Resume::Reset,
        }
    }

    fn emit(&mut self, event: TimelineEvent) {
        self.seq += 1;
        let numbered = (self.seq, Arc::new(event));
        if self.buffer.len() == BUFFER {
            self.buffer.pop_front();
        }
        self.buffer.push_back(numbered.clone());
        let _ = self.sender.send(numbered);
    }

    /// Reads what was appended; the whole file again when it was replaced, shortened or forked.
    pub fn poll(&mut self) -> std::io::Result<()> {
        let mut file = match std::fs::File::open(&self.path) {
            Ok(file) => file,
            // A new session's transcript, not written yet.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && self.consumed == 0 => return Ok(()),
            Err(error) => return Err(error),
        };
        let size = file.metadata()?.len();
        let mut head = vec![0; (size as usize).min(HEAD)];
        file.read_exact(&mut head)?;
        let replaced = size < self.consumed || head[..self.head.len().min(head.len())] != self.head[..self.head.len().min(head.len())];
        if replaced {
            return self.reload();
        }
        if self.head.len() < HEAD {
            self.head = head;
        }
        if size == self.consumed {
            return Ok(());
        }
        file.seek(SeekFrom::Start(self.consumed))?;
        let mut bytes = Vec::new();
        file.take(size - self.consumed).read_to_end(&mut bytes)?;
        let (lines, used) = parse_with_offsets(&bytes, self.consumed);
        if used == 0 {
            return Ok(());
        }
        self.consumed += used;
        let values: Vec<_> = lines.into_iter().map(|l| l.value).collect();
        match self.timeline.append(&values) {
            Some(events) => events.into_iter().for_each(|e| self.emit(e)),
            None => return self.reload(),
        }
        // The transcript has the streamed block now (its event replaced the provisional one).
        let landed = self
            .streaming
            .as_ref()
            .is_some_and(|(_, block)| self.timeline.turns().iter().flat_map(|t| &t.blocks).any(|b| b.id == block.id));
        if landed {
            self.streaming = None;
        }
        Ok(())
    }

    fn reload(&mut self) -> std::io::Result<()> {
        let fresh = Follower::load(self.path.clone(), self.epoch, self.running)?;
        self.consumed = fresh.consumed;
        self.head = fresh.head;
        self.timeline = fresh.timeline;
        self.emit(TimelineEvent::Reset);
        Ok(())
    }
}

struct Followed {
    follower: Arc<Mutex<Follower>>,
    /// Woken when the transcript changes.
    wake: Arc<tokio::sync::Notify>,
}

/// The followers, by session id.
#[derive(Default)]
pub struct Live {
    followers: Mutex<HashMap<String, Followed>>,
    epochs: AtomicU64,
    /// File changes are watched: polling is only the safety net.
    watched: AtomicBool,
    /// What the runtime says, kept for followers started later: each session's state, and which run a turn.
    states: Mutex<HashMap<String, SessionState>>,
    running: Mutex<HashSet<String>>,
    /// Where the transcripts of sessions the runtime started will be (before Claude Code writes them).
    paths: Mutex<HashMap<String, PathBuf>>,
    changes: Changes,
}

/// The sessions whose transcript or state changed, by id, for the machine's event stream.
pub struct Changes(broadcast::Sender<String>);

impl Default for Changes {
    fn default() -> Changes {
        Changes(broadcast::channel(4096).0)
    }
}

impl Live {
    /// Each session whose transcript or state changes from now on (repeatedly, while a turn runs).
    pub fn changes(&self) -> broadcast::Receiver<String> {
        self.changes.0.subscribe()
    }
    pub fn get(&self, session_id: &str) -> Option<Arc<Mutex<Follower>>> {
        self.followers.lock().unwrap().get(session_id).map(|f| f.follower.clone())
    }

    /// The session's running state, as the runtime last set it (idle when it never did).
    pub fn state(&self, session_id: &str) -> SessionState {
        self.states.lock().unwrap().get(session_id).cloned().unwrap_or_default()
    }

    pub fn running(&self, session_id: &str) -> bool {
        self.running.lock().unwrap().contains(session_id)
    }

    /// The runtime's state for a session: kept, and sent to its watchers when it changed.
    pub fn set_state(&self, session_id: &str, state: SessionState) {
        let changed = self.states.lock().unwrap().insert(session_id.to_owned(), state.clone()).as_ref() != Some(&state);
        if !changed {
            return;
        }
        if let Some(follower) = self.get(session_id) {
            follower.lock().unwrap().emit(TimelineEvent::State { state });
        }
        let _ = self.changes.0.send(session_id.to_owned());
    }

    /// Whether the session's latest turn runs, as the runtime says.
    pub fn set_running(&self, session_id: &str, running: bool) {
        let changed = if running {
            self.running.lock().unwrap().insert(session_id.to_owned())
        } else {
            self.running.lock().unwrap().remove(session_id)
        };
        if changed && let Some(follower) = self.get(session_id) {
            follower.lock().unwrap().set_running(running);
        }
    }

    /// A block Claude Code started streaming in the session's turn `turn_id`.
    pub fn stream_block(&self, session_id: &str, turn_id: &str, block: Block) {
        if let Some(follower) = self.get(session_id) {
            follower.lock().unwrap().stream_block(turn_id.to_owned(), block);
        }
    }

    /// Text streamed onto that block.
    pub fn stream_delta(&self, session_id: &str, block_id: &str, append: &str) {
        if let Some(follower) = self.get(session_id) {
            follower.lock().unwrap().stream_delta(block_id, append);
        }
    }

    /// Where a session the runtime started keeps its transcript, before it exists.
    pub fn set_path(&self, session_id: &str, path: PathBuf) {
        self.paths.lock().unwrap().insert(session_id.to_owned(), path);
    }

    pub fn path(&self, session_id: &str) -> Option<PathBuf> {
        self.paths.lock().unwrap().get(session_id).cloned()
    }

    /// Says that file changes are watched (and followers woken), so they need not poll often.
    pub fn set_watched(&self, watched: bool) {
        self.watched.store(watched, Ordering::Relaxed);
    }

    /// A transcript changed: its follower, if any, reads it now.
    pub fn wake(&self, session_id: &str) {
        if let Some(followed) = self.followers.lock().unwrap().get(session_id) {
            followed.wake.notify_one();
        }
        let _ = self.changes.0.send(session_id.to_owned());
    }

    /// The session's follower, started when there is none. It reads its transcript when woken, and every so often in
    /// case a change went unseen.
    pub fn follow(self: &Arc<Self>, session_id: &str, path: PathBuf) -> std::io::Result<Arc<Mutex<Follower>>> {
        let mut followers = self.followers.lock().unwrap();
        if let Some(followed) = followers.get(session_id) {
            return Ok(followed.follower.clone());
        }
        // Epochs start from the clock, so a restarted daemon never reuses one.
        let epoch = crate::auth::now_ms() * 1000 + self.epochs.fetch_add(1, Ordering::Relaxed) % 1000;
        let follower = Arc::new(Mutex::new(Follower::load(path, epoch, self.running(session_id))?));
        let wake = Arc::new(tokio::sync::Notify::new());
        followers.insert(
            session_id.to_owned(),
            Followed {
                follower: follower.clone(),
                wake: wake.clone(),
            },
        );
        let live = self.clone();
        let id = session_id.to_owned();
        let polled = follower.clone();
        tokio::spawn(async move {
            let mut heard = tokio::time::Instant::now();
            loop {
                let interval = if live.watched.load(Ordering::Relaxed) {
                    WATCHED_POLL_INTERVAL
                } else {
                    POLL_INTERVAL
                };
                tokio::select! {
                    _ = wake.notified() => {}
                    _ = tokio::time::sleep(interval) => {}
                }
                let listeners = {
                    let mut follower = polled.lock().unwrap();
                    // A transcript that went away (the session was deleted) ends the follower.
                    if follower.poll().is_err() {
                        break;
                    }
                    follower.sender.receiver_count()
                };
                if listeners > 0 {
                    heard = tokio::time::Instant::now();
                } else if heard.elapsed() >= IDLE_LIMIT {
                    break;
                }
            }
            live.followers.lock().unwrap().remove(&id);
        });
        Ok(follower)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use serde_json::json;

    use super::*;

    fn append(path: &std::path::Path, line: serde_json::Value) {
        let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        writeln!(file, "{line}").unwrap();
    }

    #[test]
    fn numbers_appended_events_and_resumes_or_resets() {
        let dir = std::env::temp_dir().join(format!("cotta-live-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        std::fs::write(
            &path,
            format!("{}\n", json!({ "type": "user", "uuid": "p1", "message": { "content": "one" } })),
        )
        .unwrap();
        let mut follower = Follower::load(path.clone(), 7, false).unwrap();
        assert_eq!(follower.seq(), "7-0");
        assert_eq!(follower.turns().len(), 1);

        // Half a line: nothing yet.
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"{\"type\":")
            .unwrap();
        follower.poll().unwrap();
        assert_eq!(follower.seq(), "7-0");
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(
            file,
            "\"assistant\",\"uuid\":\"a1\",\"parentUuid\":\"p1\",\"message\":{{\"id\":\"m1\",\"content\":[{{\"type\":\"text\",\"text\":\"hi\"}}]}}}}"
        )
        .unwrap();
        follower.poll().unwrap();
        assert_eq!(follower.seq(), "7-1");
        assert!(matches!(&*follower.buffer[0].1, TimelineEvent::Block { block, .. } if block.id == "m1:0"));

        let Resume::Replay(events) = follower.resume(Some("7-0")) else {
            panic!()
        };
        assert_eq!(events.len(), 1);
        assert!(matches!(follower.resume(Some("7-1")), Resume::Replay(e) if e.is_empty()));
        assert!(matches!(follower.resume(Some("6-0")), Resume::Reset));
        assert!(matches!(follower.resume(Some("7-9")), Resume::Reset));
        let read = format!("o{}", std::fs::metadata(&path).unwrap().len());
        assert!(matches!(follower.resume(Some(&read)), Resume::Replay(e) if e.is_empty()));
        assert!(matches!(follower.resume(Some("o1")), Resume::Reset));

        // An edited prompt forks the branch: the timeline is read again and clients reset.
        append(
            &path,
            json!({ "type": "user", "uuid": "p1b", "message": { "content": "one, edited" } }),
        );
        follower.poll().unwrap();
        assert!(matches!(&*follower.buffer.back().unwrap().1, TimelineEvent::Reset));
        assert_eq!(follower.turns()[0].meta.turn_id, "p1b");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_streamed_block_shows_until_the_transcript_has_it() {
        let dir = std::env::temp_dir().join(format!("cotta-live-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        // A new session: no transcript yet.
        let mut follower = Follower::load(path.clone(), 3, true).unwrap();
        follower.poll().unwrap();
        assert!(follower.turns().is_empty());
        std::fs::write(
            &path,
            format!("{}\n", json!({ "type": "user", "uuid": "p1", "message": { "content": "one" } })),
        )
        .unwrap();
        follower.poll().unwrap();

        let block = Block {
            id: "m1:0".into(),
            timestamp_ms: None,
            content: BlockContent::AssistantText {
                text: String::new(),
                streaming: true,
            },
        };
        follower.stream_block("p1".into(), block);
        follower.stream_delta("m1:0", "h");
        follower.stream_delta("other", "x");
        follower.stream_delta("m1:0", "i");
        let deltas: Vec<_> = follower
            .buffer
            .iter()
            .filter_map(|(_, e)| match &**e {
                TimelineEvent::BlockDelta { append, .. } => Some(append.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(deltas, ["h", "i"]);
        assert!(matches!(&follower.streaming().unwrap().1.content, BlockContent::AssistantText { text, .. } if text == "hi"));

        append(
            &path,
            json!({ "type": "assistant", "uuid": "a1", "parentUuid": "p1",
                    "message": { "id": "m1", "content": [{ "type": "text", "text": "hi" }] } }),
        );
        follower.poll().unwrap();
        assert!(follower.streaming().is_none());
        assert!(
            matches!(&*follower.buffer.back().unwrap().1, TimelineEvent::Block { block, .. } if block.id == "m1:0" && matches!(&block.content, BlockContent::AssistantText { streaming: false, .. }))
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
