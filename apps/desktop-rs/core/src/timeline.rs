//! A session's timeline as the app holds it: the turns loaded so far and the session's running state, kept current by
//! the session's event stream (docs/next-generation/daemon-api.md §3.4.1, §4.1). The daemon resumes the stream after
//! the `seq` the page showed, so every event received applies.
use cotta_protocol::sessions::SessionState;
use cotta_protocol::timeline::{Block, BlockContent, TimelineEvent, TimelinePage, Turn, TurnMeta};
use serde_json::Value;

/// Decodes a block, keeping it when it is of a kind this app doesn't know (a newer daemon's): it becomes `Unknown`.
pub fn decode_block(value: Value) -> Block {
    serde_json::from_value(value.clone()).unwrap_or_else(|_| Block {
        id: value.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
        timestamp_ms: value.get("timestampMs").and_then(Value::as_u64),
        content: BlockContent::Unknown {
            raw_type: value.get("kind").and_then(Value::as_str).unwrap_or("unknown").to_owned(),
        },
    })
}

fn take_blocks(value: &mut Value) -> Vec<Block> {
    let blocks = value
        .get_mut("blocks")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    blocks.into_iter().map(decode_block).collect()
}

/// A turn, decoded leniently (see `decode_block`).
pub fn decode_turn(mut value: Value) -> Result<Turn, serde_json::Error> {
    let blocks = take_blocks(&mut value);
    let mut turn: Turn = serde_json::from_value(value)?;
    turn.blocks = blocks;
    Ok(turn)
}

/// `GET …/timeline`, decoded leniently.
pub fn decode_page(mut value: Value) -> Result<TimelinePage, serde_json::Error> {
    let turns = value
        .get_mut("turns")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    let mut page: TimelinePage = serde_json::from_value(value)?;
    page.turns = turns.into_iter().map(decode_turn).collect::<Result<_, _>>()?;
    Ok(page)
}

/// One event of `GET …/events`, decoded leniently.
pub fn decode_event(data: &str) -> Result<TimelineEvent, serde_json::Error> {
    let mut value: Value = serde_json::from_str(data)?;
    if value.get("type").and_then(Value::as_str) == Some("block")
        && let Some(block) = value.get_mut("block").map(Value::take)
    {
        let turn_id = value.get("turnId").and_then(Value::as_str).unwrap_or_default().to_owned();
        return Ok(TimelineEvent::Block {
            turn_id,
            block: decode_block(block),
        });
    }
    serde_json::from_value(value)
}

/// What an event changed.
#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    /// The turn at this index changed or arrived.
    Turn(usize),
    State,
    /// The timeline can't follow from here (the daemon said `reset`, or a delta for a block it doesn't have): load it
    /// again.
    Reload,
}

pub struct SessionTimeline {
    pub session_id: String,
    /// Oldest first.
    pub turns: Vec<Turn>,
    pub state: SessionState,
    /// Where the next older page ends (`?before=`); none when the oldest turn is loaded.
    pub older: Option<String>,
}

impl SessionTimeline {
    pub fn new(session_id: String, page: TimelinePage, state: SessionState) -> SessionTimeline {
        SessionTimeline {
            session_id,
            turns: page.turns,
            state,
            older: page.before,
        }
    }

    /// Adds an older page in front of the loaded turns.
    pub fn prepend(&mut self, page: TimelinePage) {
        let known: std::collections::HashSet<&str> = self.turns.iter().map(|t| t.meta.turn_id.as_str()).collect();
        let mut older: Vec<Turn> = page
            .turns
            .into_iter()
            .filter(|t| !known.contains(t.meta.turn_id.as_str()))
            .collect();
        older.append(&mut self.turns);
        self.turns = older;
        self.older = page.before;
    }

    fn turn_index(&mut self, turn_id: &str) -> usize {
        match self.turns.iter().position(|t| t.meta.turn_id == turn_id) {
            Some(index) => index,
            None => {
                self.turns.push(Turn {
                    meta: TurnMeta {
                        turn_id: turn_id.to_owned(),
                        ..TurnMeta::default()
                    },
                    blocks: Vec::new(),
                });
                self.turns.len() - 1
            }
        }
    }

    pub fn apply(&mut self, event: TimelineEvent) -> Change {
        match event {
            TimelineEvent::TurnMeta { turn } => {
                let index = self.turn_index(&turn.turn_id);
                self.turns[index].meta = turn;
                Change::Turn(index)
            }
            TimelineEvent::Block { turn_id, block } => {
                let index = self.turn_index(&turn_id);
                let blocks = &mut self.turns[index].blocks;
                match blocks.iter_mut().find(|b| b.id == block.id) {
                    Some(known) => *known = block,
                    None => blocks.push(block),
                }
                Change::Turn(index)
            }
            TimelineEvent::BlockDelta { turn_id, block_id, append } => {
                let Some(index) = self.turns.iter().position(|t| t.meta.turn_id == turn_id) else {
                    return Change::Reload;
                };
                let Some(block) = self.turns[index].blocks.iter_mut().find(|b| b.id == block_id) else {
                    return Change::Reload;
                };
                match &mut block.content {
                    BlockContent::AssistantText { text, .. } => text.push_str(&append),
                    BlockContent::Thinking { text, .. } => text.get_or_insert_with(String::new).push_str(&append),
                    _ => return Change::Reload,
                }
                Change::Turn(index)
            }
            TimelineEvent::State { state } => {
                self.state = state;
                Change::State
            }
            TimelineEvent::Reset => Change::Reload,
        }
    }
}

#[cfg(test)]
mod tests {
    use cotta_protocol::sessions::SessionPhase;
    use serde_json::json;

    use super::*;

    fn timeline() -> SessionTimeline {
        let page = decode_page(json!({
            "seq": "e-10", "before": "t0",
            "turns": [{ "turnId": "t1", "status": "running", "blocks": [
                { "kind": "user_message", "id": "t1:0", "text": "hi" },
                { "kind": "assistant_text", "id": "m:0", "text": "Hel", "streaming": true },
                { "kind": "hologram", "id": "x" }
            ] }]
        }))
        .unwrap();
        SessionTimeline::new("s".into(), page, SessionState::default())
    }

    fn event(value: serde_json::Value) -> TimelineEvent {
        decode_event(&value.to_string()).unwrap()
    }

    #[test]
    fn keeps_blocks_it_does_not_know() {
        let timeline = timeline();
        assert_eq!(timeline.older.as_deref(), Some("t0"));
        let block = &timeline.turns[0].blocks[2];
        assert!(matches!(&block.content, BlockContent::Unknown { raw_type } if raw_type == "hologram") && block.id == "x");
        let unknown = event(json!({ "type": "block", "turnId": "t1", "block": { "kind": "hologram", "id": "y" } }));
        assert!(matches!(
            unknown,
            TimelineEvent::Block {
                block: Block {
                    content: BlockContent::Unknown { .. },
                    ..
                },
                ..
            }
        ));
    }

    #[test]
    fn applies_deltas_blocks_and_state() {
        let mut timeline = timeline();
        let delta = |block: &str| event(json!({ "type": "block_delta", "turnId": "t1", "blockId": block, "append": "lo" }));
        assert_eq!(timeline.apply(delta("m:0")), Change::Turn(0));
        assert!(matches!(&timeline.turns[0].blocks[1].content, BlockContent::AssistantText { text, .. } if text == "Hello"));
        assert_eq!(timeline.apply(delta("nope")), Change::Reload);

        // The landed block replaces the streamed one.
        let landed =
            event(json!({ "type": "block", "turnId": "t1", "block": { "kind": "assistant_text", "id": "m:0", "text": "Hello!" } }));
        assert_eq!(timeline.apply(landed), Change::Turn(0));
        assert_eq!(timeline.turns[0].blocks.len(), 3);
        let state = event(
            json!({ "type": "state", "state": { "owner": "cotta", "phase": "busy", "activeTurnId": "t1",
            "pendingApprovals": [], "backgroundTasks": [], "contextUsage": null, "turnOptions": {} } }),
        );
        assert_eq!(timeline.apply(state), Change::State);
        assert_eq!(timeline.state.phase, SessionPhase::Busy);
        assert_eq!(timeline.apply(event(json!({ "type": "reset" }))), Change::Reload);
    }

    #[test]
    fn a_new_turn_comes_by_its_meta_and_blocks() {
        let mut timeline = timeline();
        let meta = event(json!({ "type": "turn_meta", "turn": { "turnId": "t1", "status": "settled" } }));
        assert_eq!(timeline.apply(meta), Change::Turn(0));
        assert_eq!(timeline.turns[0].blocks.len(), 3, "meta keeps the blocks");
        let meta = event(json!({ "type": "turn_meta", "turn": { "turnId": "t2", "status": "running" } }));
        assert_eq!(timeline.apply(meta), Change::Turn(1));
        let block = event(json!({ "type": "block", "turnId": "t2", "block": { "kind": "user_message", "id": "t2:0", "text": "again" } }));
        assert_eq!(timeline.apply(block), Change::Turn(1));
        assert_eq!(timeline.turns[1].blocks.len(), 1);
    }
}
