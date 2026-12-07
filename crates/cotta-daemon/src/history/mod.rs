//! The H domain (docs/next-generation/daemon.md §3): sessions read from Claude Code's transcripts. So far the timeline:
//! which lines make up the current branch ([`branch`]), how a tool call is shown ([`tools`]), and the projection into
//! turns and blocks ([`project`]).
pub mod branch;
pub mod project;
pub mod tools;

use std::collections::HashSet;

use cotta_protocol::timeline::{TimelineEvent, Turn};
use serde_json::Value;

use self::branch::Node;
use self::project::Projector;

/// A session's timeline, kept current as its transcript grows.
pub struct Timeline {
    lines: Vec<Value>,
    projector: Projector,
    /// The uuids of the lines on the current branch.
    on_branch: HashSet<String>,
    /// Lines on the branch that something other than a tool result already continues: one more such child is a fork.
    continued: HashSet<String>,
    running: bool,
}

/// Parses JSONL; a line that does not parse (one being written, or damaged) is skipped.
pub fn parse_lines(bytes: &[u8]) -> Vec<Value> {
    bytes
        .split(|b| *b == b'\n')
        .filter(|l| !l.iter().all(u8::is_ascii_whitespace))
        .filter_map(|l| serde_json::from_slice(l).ok())
        .collect()
}

impl Timeline {
    pub fn new(lines: Vec<Value>) -> Timeline {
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
            lines,
            projector,
            on_branch,
            continued,
            running: false,
        }
    }

    /// Whether a new line forks the branch (a `/rewind`): it continues a line that something else already continues, or
    /// one that is not on the branch.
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
        self.running = running;
        let changes = self.projector.set_running(running);
        self.projector.events(&changes)
    }

    /// New lines at the end of the transcript; the events for what they changed. A line that forks the branch (a
    /// `/rewind`) changes which branch is shown: the timeline is rebuilt and the events are a `Reset`.
    pub fn append(&mut self, lines: Vec<Value>) -> Vec<TimelineEvent> {
        let mut changes = Vec::new();
        let mut rebuild = false;
        for line in lines {
            let node = Node::from_line(&line);
            rebuild = rebuild || self.forks(&node);
            if !rebuild && !node.sidechain {
                if let Some(uuid) = &node.uuid {
                    self.on_branch.insert(uuid.clone());
                    if !node.tool_result {
                        self.continued.extend(node.link().map(str::to_owned));
                    }
                }
                changes.extend(self.projector.push(&line));
            }
            self.lines.push(line);
        }
        if rebuild {
            let lines = std::mem::take(&mut self.lines);
            let running = self.running;
            *self = Timeline::new(lines);
            self.set_running(running);
            return vec![TimelineEvent::Reset];
        }
        self.projector.events(&changes)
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
    fn appended_lines_become_events_and_a_rewind_resets() {
        let mut timeline = Timeline::new(vec![line("p1", None, "one"), answer("a1", "p1")]);
        assert_eq!(timeline.turns().len(), 1);
        let events = timeline.append(vec![line("p2", Some("a1"), "two")]);
        assert!(matches!(&events[0], TimelineEvent::TurnMeta { turn } if turn.turn_id == "p2"));
        assert!(matches!(&events[1], TimelineEvent::Block { turn_id, .. } if turn_id == "p2"));
        // Rewound to a1, a new second prompt replaces "two".
        let events = timeline.append(vec![line("p2b", Some("a1"), "two again")]);
        assert_eq!(events, vec![TimelineEvent::Reset]);
        let turns = timeline.turns();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[1].meta.turn_id, "p2b");
        assert_eq!(turns[1].meta.abandoned_branches, 1);
    }

    #[test]
    fn skips_lines_that_do_not_parse() {
        let bytes = b"{\"type\":\"user\",\"uuid\":\"p1\",\"message\":{\"content\":\"hi\"}}\n{\"type\":\"user\",\"uu\n";
        assert_eq!(parse_lines(bytes).len(), 1);
    }
}
