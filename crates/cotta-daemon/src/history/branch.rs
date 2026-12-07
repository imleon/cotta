//! Which transcript lines make up the current branch (daemon-api.md §4.1, decision 4). `/rewind` leaves the old lines in
//! the file and continues from an earlier one, so the transcript is a tree; only the branch ending at the latest line
//! is shown. That is the `parentUuid` chain from the last line, crossing each compaction by `logicalParentUuid` (the
//! boundary's own parent is null), plus the parallel tool calls of one API message and their results: each call
//! continues the one before and each result its own call, while the conversation continues from one of the results,
//! so the others fall off the plain chain while belonging to it. A rewind or a retry is always another message.
use std::collections::{HashMap, HashSet};

/// What the branch needs of a line.
#[derive(Clone, Debug, Default)]
pub struct Node {
    pub uuid: Option<String>,
    pub parent: Option<String>,
    /// A compaction boundary's link to the line before it.
    pub logical_parent: Option<String>,
    pub sidechain: bool,
    /// Only tool results: a user line that carries no input of its own.
    pub tool_result: bool,
    /// An assistant line's API message: the lines of one message (its parallel tool calls) share it.
    pub message_id: Option<String>,
}

impl Node {
    pub fn from_line(line: &serde_json::Value) -> Node {
        let content = &line["message"]["content"];
        Node {
            uuid: line["uuid"].as_str().map(str::to_owned),
            parent: line["parentUuid"].as_str().map(str::to_owned),
            logical_parent: line["logicalParentUuid"].as_str().map(str::to_owned),
            sidechain: line["isSidechain"] == true,
            tool_result: line["type"] == "user"
                && content
                    .as_array()
                    .is_some_and(|parts| !parts.is_empty() && parts.iter().all(|p| p["type"] == "tool_result")),
            message_id: (line["type"] == "assistant")
                .then(|| line["message"]["id"].as_str().map(str::to_owned))
                .flatten(),
        }
    }

    /// The line it continues: its parent, or across a compaction the line before the boundary.
    pub fn link(&self) -> Option<&str> {
        self.parent.as_deref().or(self.logical_parent.as_deref())
    }
}

pub struct Branch {
    /// Indexes (into the lines given) of the lines on the current branch.
    pub lines: HashSet<usize>,
    /// For a line on the branch where others were left by `/rewind`: how many (keyed by the uuid of the line kept).
    pub abandoned: HashMap<String, u32>,
    /// The latest line on the branch: where the next line is expected to continue.
    pub leaf: Option<String>,
}

pub fn current(nodes: &[Node]) -> Branch {
    let index: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .filter_map(|(i, n)| Some((n.uuid.as_deref()?, i)))
        .collect();
    let leaf = nodes.iter().rposition(|n| n.uuid.is_some() && !n.sidechain);
    let mut on: HashSet<usize> = HashSet::new();
    let mut cursor = leaf;
    while let Some(i) = cursor {
        if !on.insert(i) {
            break;
        }
        cursor = nodes[i].link().and_then(|p| index.get(p).copied());
    }
    // Parallel calls of a message on the chain, and results, hanging off it (and whatever hangs off those).
    loop {
        let messages: HashSet<&str> = on.iter().filter_map(|i| nodes[*i].message_id.as_deref()).collect();
        let more: Vec<usize> = nodes
            .iter()
            .enumerate()
            .filter(|(i, n)| {
                let sibling = n.tool_result || n.message_id.as_deref().is_some_and(|m| messages.contains(m));
                !on.contains(i) && sibling && !n.sidechain && n.link().and_then(|p| index.get(p)).is_some_and(|p| on.contains(p))
            })
            .map(|(i, _)| i)
            .collect();
        if more.is_empty() {
            break;
        }
        on.extend(more);
    }
    // A line on the branch with children off it: the kept child carries the count of those left.
    let mut kept: HashMap<&str, &str> = HashMap::new();
    let mut left: HashMap<&str, u32> = HashMap::new();
    for (i, node) in nodes.iter().enumerate() {
        let (Some(uuid), Some(parent)) = (node.uuid.as_deref(), node.link()) else {
            continue;
        };
        if node.sidechain || node.tool_result || !index.get(parent).is_some_and(|p| on.contains(p)) {
            continue;
        }
        if on.contains(&i) {
            kept.insert(parent, uuid);
        } else {
            *left.entry(parent).or_default() += 1;
        }
    }
    let abandoned = left
        .into_iter()
        .filter_map(|(parent, count)| Some((kept.get(parent)?.to_string(), count)))
        .collect();
    Branch {
        lines: on,
        abandoned,
        leaf: leaf.and_then(|i| nodes[i].uuid.clone()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(uuid: &str, parent: Option<&str>) -> Node {
        Node {
            uuid: Some(uuid.into()),
            parent: parent.map(Into::into),
            ..Node::default()
        }
    }

    fn result(uuid: &str, parent: &str) -> Node {
        Node {
            tool_result: true,
            ..node(uuid, Some(parent))
        }
    }

    #[test]
    fn follows_the_latest_branch_and_counts_the_ones_left() {
        // p1 → a1 → p2 → a2 ; rewound to a1: p2' → a2'
        let nodes = vec![
            node("p1", None),
            node("a1", Some("p1")),
            node("p2", Some("a1")),
            node("a2", Some("p2")),
            node("p2b", Some("a1")),
            node("a2b", Some("p2b")),
        ];
        let branch = current(&nodes);
        let mut on: Vec<usize> = branch.lines.into_iter().collect();
        on.sort();
        assert_eq!(on, [0, 1, 4, 5]);
        assert_eq!(branch.abandoned.get("p2b"), Some(&1));
        assert_eq!(branch.leaf.as_deref(), Some("a2b"));
    }

    #[test]
    fn keeps_parallel_calls_with_their_results_and_crosses_compactions() {
        let call = |uuid: &str, parent: &str| Node {
            message_id: Some("m1".into()),
            ..node(uuid, Some(parent))
        };
        // Two calls of one message; the conversation goes on from the first call's result, as Claude Code writes it.
        let nodes = vec![
            node("p1", None),
            call("t1", "p1"),
            call("t2", "t1"),
            result("r2", "t2"),
            result("r1", "t1"),
            node("a", Some("r1")),
            Node {
                logical_parent: Some("a".into()),
                ..node("boundary", None)
            },
            node("after", Some("boundary")),
        ];
        let branch = current(&nodes);
        assert_eq!(branch.lines.len(), nodes.len());
        assert!(branch.abandoned.is_empty());
    }
}
