//! The H domain (docs/next-generation/daemon.md §3): sessions read from Claude Code's transcripts. The timeline is
//! which lines make up the current branch ([`branch`]), how a tool call is shown ([`tools`]) and the projection into
//! turns and blocks ([`project`]); the offset index pages it without holding it ([`index`]); followers keep the
//! sessions apps watch current and number their events ([`live`]); [`sessions`] puts them together for the API.
pub mod branch;
pub mod index;
pub mod live;
pub mod project;
pub mod projects;
pub mod sessions;
pub mod tools;
pub mod watch;

use std::collections::HashSet;

use cotta_protocol::timeline::{TimelineEvent, Turn};
use serde_json::Value;

use self::branch::Node;
use self::project::Projector;

/// One parsed line and where it is in the file.
pub struct Line {
    pub start: u64,
    pub value: Value,
}

/// Parses the complete lines of JSONL (`base`: the bytes' offset in the file). A line that does not parse (damaged)
/// is skipped. Returns the lines and how many bytes they take: a last line without its newline is still being written,
/// and is left for later.
pub fn parse_with_offsets(bytes: &[u8], base: u64) -> (Vec<Line>, u64) {
    let complete = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    let mut lines = Vec::new();
    let mut start = 0;
    for chunk in bytes[..complete].split_inclusive(|b| *b == b'\n') {
        if !chunk.iter().all(u8::is_ascii_whitespace)
            && let Ok(value) = serde_json::from_slice(chunk)
        {
            lines.push(Line {
                start: base + start as u64,
                value,
            });
        }
        start += chunk.len();
    }
    (lines, complete as u64)
}

/// The complete lines' values.
pub fn parse_lines(bytes: &[u8]) -> Vec<Value> {
    parse_with_offsets(bytes, 0).0.into_iter().map(|l| l.value).collect()
}

/// A session's timeline, kept current as its transcript grows.
pub struct Timeline {
    projector: Projector,
    /// The uuids of the lines on the current branch.
    on_branch: HashSet<String>,
    /// Lines on the branch that something other than a tool result already continues: one more such child is a fork.
    continued: HashSet<String>,
}

impl Timeline {
    pub fn new(lines: &[Value]) -> Timeline {
        let nodes: Vec<Node> = lines.iter().map(Node::from_line).collect();
        let branch = branch::current(&nodes);
        let mut projector = Projector::new(branch.abandoned);
        let mut on_branch = HashSet::new();
        let mut continued = HashSet::new();
        for (i, line) in lines.iter().enumerate() {
            if branch.lines.contains(&i) {
                projector.push(line);
                let node = &nodes[i];
                on_branch.extend(node.uuid.clone());
                if !node.tool_result {
                    continued.extend(node.link().map(str::to_owned));
                }
            }
        }
        Timeline {
            projector,
            on_branch,
            continued,
        }
    }

    /// Whether a new line forks the branch (a `/rewind`, an edited prompt): it continues a line that something else
    /// already continues, or one that is not on the branch.
    fn forks(&self, node: &Node) -> bool {
        if node.uuid.is_none() || node.sidechain {
            return false;
        }
        match node.link() {
            None => !self.on_branch.is_empty(),
            Some(parent) => !self.on_branch.contains(parent) || (!node.tool_result && self.continued.contains(parent)),
        }
    }

    pub fn turns(&self) -> &[Turn] {
        self.projector.turns()
    }

    /// Whether the session runs a turn now (from the runtime); the events for what that changes.
    pub fn set_running(&mut self, running: bool) -> Vec<TimelineEvent> {
        let changes = self.projector.set_running(running);
        self.projector.events(&changes)
    }

    /// New lines at the end of the transcript; the events for what they changed. None when a line forks the branch:
    /// which branch is shown changes, so the caller builds the timeline again from the whole file (and clients reset).
    pub fn append(&mut self, lines: &[Value]) -> Option<Vec<TimelineEvent>> {
        let mut changes = Vec::new();
        for line in lines {
            let node = Node::from_line(line);
            if self.forks(&node) {
                return None;
            }
            if node.sidechain {
                continue;
            }
            if let Some(uuid) = &node.uuid {
                self.on_branch.insert(uuid.clone());
                if !node.tool_result {
                    self.continued.extend(node.link().map(str::to_owned));
                }
            }
            changes.extend(self.projector.push(line));
        }
        Some(self.projector.events(&changes))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn line(uuid: &str, parent: Option<&str>, text: &str) -> Value {
        json!({ "type": "user", "uuid": uuid, "parentUuid": parent, "message": { "content": text } })
    }

    fn answer(uuid: &str, parent: &str) -> Value {
        json!({ "type": "assistant", "uuid": uuid, "parentUuid": parent,
                "message": { "id": format!("m-{uuid}"), "content": [{ "type": "text", "text": "ok" }] } })
    }

    #[test]
    fn appended_lines_become_events_and_a_fork_asks_for_a_rebuild() {
        let mut lines = vec![line("p1", None, "one"), answer("a1", "p1")];
        let mut timeline = Timeline::new(&lines);
        assert_eq!(timeline.turns().len(), 1);
        let events = timeline.append(&[line("p2", Some("a1"), "two")]).unwrap();
        assert!(matches!(&events[0], TimelineEvent::TurnMeta { turn } if turn.turn_id == "p2"));
        assert!(matches!(&events[1], TimelineEvent::Block { turn_id, .. } if turn_id == "p2"));
        lines.push(line("p2", Some("a1"), "two"));
        // Rewound to a1, a new second prompt replaces "two".
        let again = line("p2b", Some("a1"), "two again");
        assert!(timeline.append(std::slice::from_ref(&again)).is_none());
        lines.push(again);
        let rebuilt = Timeline::new(&lines);
        assert_eq!(rebuilt.turns()[1].meta.turn_id, "p2b");
        assert_eq!(rebuilt.turns()[1].meta.abandoned_branches, 1);
    }

    #[test]
    fn leaves_a_line_still_being_written() {
        let bytes = b"{\"type\":\"user\",\"uuid\":\"p1\"}\nnot json\n{\"type\":\"user\",\"uu";
        let (lines, used) = parse_with_offsets(bytes, 100);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].start, 100);
        assert_eq!(used, 37);
    }
}
