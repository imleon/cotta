//! A session's timeline as the app holds it: the turns loaded so far, kept current by the session's event stream
//! (docs/next-generation/daemon-api.md §3.4.1).
use cotta_protocol::{SessionEventV2, SessionStateV2, SessionTimelineV2, TimelineBlockV2, TurnV2};
use serde_json::Value;

/// Decodes a turn, keeping it when one of its blocks is of a kind this app doesn't know (a newer daemon's): that block
/// becomes `Unknown`.
pub fn decode_turn(mut value: Value) -> Result<TurnV2, serde_json::Error> {
    let blocks = value
        .get_mut("blocks")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    if let Some(object) = value.as_object_mut() {
        object.insert("blocks".into(), Value::Array(Vec::new()));
    }
    let mut turn: TurnV2 = serde_json::from_value(value)?;
    turn.blocks = blocks.into_iter().map(decode_block).collect();
    Ok(turn)
}

fn decode_block(value: Value) -> TimelineBlockV2 {
    serde_json::from_value(value.clone()).unwrap_or_else(|_| TimelineBlockV2::Unknown {
        id: value.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
        raw_type: value.get("kind").and_then(Value::as_str).unwrap_or("unknown").to_owned(),
        timestamp_ms: None,
    })
}

fn decode_turns(value: &mut Value) -> Result<Vec<TurnV2>, serde_json::Error> {
    let turns = value
        .get_mut("turns")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    turns.into_iter().map(decode_turn).collect()
}

/// `GET …/timeline`, decoded leniently (see `decode_turn`).
pub fn decode_timeline(mut value: Value) -> Result<SessionTimelineV2, serde_json::Error> {
    let turns = decode_turns(&mut value)?;
    if let Some(object) = value.as_object_mut() {
        object.insert("turns".into(), Value::Array(Vec::new()));
    }
    let mut timeline: SessionTimelineV2 = serde_json::from_value(value)?;
    timeline.turns = turns;
    Ok(timeline)
}

/// One event of `GET …/events`, decoded leniently.
pub fn decode_event(data: &str) -> Result<SessionEventV2, serde_json::Error> {
    let mut value: Value = serde_json::from_str(data)?;
    if value.get("type").and_then(Value::as_str) == Some("turn")
        && let Some(turn) = value.get_mut("turn").map(Value::take)
    {
        let seq = value.get("seq").and_then(Value::as_i64).unwrap_or_default();
        return Ok(SessionEventV2::Turn {
            seq,
            turn: decode_turn(turn)?,
        });
    }
    serde_json::from_value(value)
}

pub fn block_id(block: &TimelineBlockV2) -> &str {
    match block {
        TimelineBlockV2::UserMessage { id, .. }
        | TimelineBlockV2::LocalCommand { id, .. }
        | TimelineBlockV2::AssistantText { id, .. }
        | TimelineBlockV2::Thinking { id, .. }
        | TimelineBlockV2::ToolCall { id, .. }
        | TimelineBlockV2::AskUserQuestion { id, .. }
        | TimelineBlockV2::TaskNotification { id, .. }
        | TimelineBlockV2::PeerMessage { id, .. }
        | TimelineBlockV2::SkillMeta { id, .. }
        | TimelineBlockV2::Interrupt { id, .. }
        | TimelineBlockV2::Error { id, .. }
        | TimelineBlockV2::Unknown { id, .. } => id,
    }
}

/// What an event changed.
#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    /// Nothing (an event already applied).
    None,
    /// The turn at this index changed or arrived.
    Turn(usize),
    State,
    /// The timeline can't follow from here (the daemon said `reset`, or a delta for a block it doesn't have): load it
    /// again.
    Reload,
}

pub struct SessionTimeline {
    pub session_id: String,
    /// The last event applied (or the one the loaded page agrees with).
    pub seq: i64,
    /// Oldest first.
    pub turns: Vec<TurnV2>,
    pub state: SessionStateV2,
    /// Where the next older page starts; none when the oldest turn is loaded.
    pub older: Option<String>,
}

impl SessionTimeline {
    pub fn new(page: SessionTimelineV2) -> SessionTimeline {
        SessionTimeline {
            session_id: page.session_id,
            seq: page.seq,
            turns: page.turns,
            state: page.state,
            older: page.next_cursor,
        }
    }

    /// Adds an older page in front of the loaded turns.
    pub fn prepend(&mut self, page: SessionTimelineV2) {
        let known: std::collections::HashSet<&str> = self.turns.iter().map(|t| t.turn_id.as_str()).collect();
        let mut older: Vec<TurnV2> = page.turns.into_iter().filter(|t| !known.contains(t.turn_id.as_str())).collect();
        older.append(&mut self.turns);
        self.turns = older;
        self.older = page.next_cursor;
    }

    pub fn apply(&mut self, event: SessionEventV2) -> Change {
        let seq = match &event {
            SessionEventV2::Turn { seq, .. }
            | SessionEventV2::BlockDelta { seq, .. }
            | SessionEventV2::State { seq, .. }
            | SessionEventV2::Reset { seq } => *seq,
        };
        if seq <= self.seq {
            return Change::None;
        }
        self.seq = seq;
        match event {
            SessionEventV2::Turn { turn, .. } => match self.turns.iter().position(|t| t.turn_id == turn.turn_id) {
                Some(index) => {
                    self.turns[index] = turn;
                    Change::Turn(index)
                }
                None => {
                    self.turns.push(turn);
                    Change::Turn(self.turns.len() - 1)
                }
            },
            SessionEventV2::BlockDelta {
                turn_id,
                block_id: id,
                append,
                ..
            } => {
                let Some(index) = self.turns.iter().position(|t| t.turn_id == turn_id) else {
                    return Change::Reload;
                };
                let Some(block) = self.turns[index].blocks.iter_mut().find(|b| block_id(b) == id) else {
                    return Change::Reload;
                };
                match block {
                    TimelineBlockV2::AssistantText { text, .. } => text.push_str(&append),
                    TimelineBlockV2::Thinking { text, .. } => text.get_or_insert_with(String::new).push_str(&append),
                    _ => return Change::Reload,
                }
                Change::Turn(index)
            }
            SessionEventV2::State { state, .. } => {
                self.state = state;
                Change::State
            }
            SessionEventV2::Reset { .. } => Change::Reload,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn page() -> SessionTimelineV2 {
        decode_timeline(json!({
            "sessionId": "s", "seq": 10,
            "turns": [{ "turnId": "t1", "status": "running", "pendingApprovals": [], "subagentCount": 0, "blocks": [
                { "kind": "user_message", "id": "t1:user", "text": "hi" },
                { "kind": "assistant_text", "id": "m:0", "text": "Hel", "streaming": true },
                { "kind": "hologram", "id": "x" }
            ] }],
            "state": { "owner": null, "phase": "busy", "activeTurnId": "t1", "pendingApprovals": [], "contextUsage": null,
                       "turnOptions": { "permissionMode": null, "model": null, "effort": null } }
        }))
        .unwrap()
    }

    #[test]
    fn keeps_blocks_it_does_not_know() {
        let page = page();
        assert!(matches!(&page.turns[0].blocks[2], TimelineBlockV2::Unknown { id, raw_type, .. } if id == "x" && raw_type == "hologram"));
    }

    #[test]
    fn applies_deltas_in_order_and_skips_old_events() {
        let mut timeline = SessionTimeline::new(page());
        let delta = |seq| {
            decode_event(&json!({ "type": "block_delta", "seq": seq, "turnId": "t1", "blockId": "m:0", "append": "lo" }).to_string())
                .unwrap()
        };
        assert_eq!(timeline.apply(delta(9)), Change::None);
        assert_eq!(timeline.apply(delta(11)), Change::Turn(0));
        assert!(matches!(&timeline.turns[0].blocks[1], TimelineBlockV2::AssistantText { text, .. } if text == "Hello"));
        let missing =
            decode_event(&json!({ "type": "block_delta", "seq": 12, "turnId": "t1", "blockId": "nope", "append": "!" }).to_string())
                .unwrap();
        assert_eq!(timeline.apply(missing), Change::Reload);
        let reset = decode_event(&json!({ "type": "reset", "seq": 13 }).to_string()).unwrap();
        assert_eq!(timeline.apply(reset), Change::Reload);
    }

    #[test]
    fn replaces_or_appends_turns() {
        let mut timeline = SessionTimeline::new(page());
        let turn = |id: &str, seq| {
            decode_event(&json!({ "type": "turn", "seq": seq, "turn": { "turnId": id, "status": "settled", "pendingApprovals": [], "subagentCount": 0, "blocks": [] } }).to_string()).unwrap()
        };
        assert_eq!(timeline.apply(turn("t1", 11)), Change::Turn(0));
        assert_eq!(timeline.apply(turn("t2", 12)), Change::Turn(1));
        assert_eq!(timeline.turns.len(), 2);
    }
}
