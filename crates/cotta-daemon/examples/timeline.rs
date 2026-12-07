//! Projects transcripts and checks the projection holds up: `cargo run --example timeline -- <file.jsonl>…`. For each
//! file: the turn and block counts, that the JSON reads back into the contract types, and that following the file
//! line by line (as a running session is followed) gives the same timeline as reading it whole. For the maintainer's
//! own transcripts; nothing of them is kept.
use std::collections::BTreeMap;

use cotta_daemon::history::{Timeline, parse_lines};
use cotta_protocol::timeline::{BlockContent, TimelineEvent, Turn};

fn main() {
    let mut kinds: BTreeMap<String, usize> = BTreeMap::new();
    let (mut files, mut turns_total, mut blocks_total, mut mismatches) = (0, 0, 0, 0);
    for path in std::env::args().skip(1) {
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let lines = parse_lines(&bytes);
        let whole = Timeline::new(lines.clone());
        let turns = whole.turns();
        files += 1;
        turns_total += turns.len();
        for turn in turns {
            blocks_total += turn.blocks.len();
            for block in &turn.blocks {
                let kind = match &block.content {
                    BlockContent::ToolCall(call) if call.display.is_some() => "tool_call (display)".to_owned(),
                    BlockContent::Unknown { raw_type } => format!("unknown: {raw_type}"),
                    other => serde_json::to_value(other).unwrap()["kind"].as_str().unwrap_or("?").to_owned(),
                };
                *kinds.entry(kind).or_default() += 1;
            }
        }
        let json = serde_json::to_string(turns).unwrap();
        let back: Vec<Turn> = serde_json::from_str(&json).expect("the JSON reads back");
        assert_eq!(back.as_slice(), turns, "{path}: round trip");

        // Followed line by line, starting from nothing.
        let mut followed = Timeline::new(Vec::new());
        let mut resets = 0;
        for line in lines {
            if followed.append(vec![line]).contains(&TimelineEvent::Reset) {
                resets += 1;
            }
        }
        if followed.turns() != turns {
            mismatches += 1;
            let first = followed.turns().iter().zip(turns).position(|(a, b)| a != b);
            println!(
                "MISMATCH {path}: {} turns followed, {} whole, first difference at turn {first:?}",
                followed.turns().len(),
                turns.len()
            );
            if let Some(t) = first {
                let (a, b) = (&followed.turns()[t], &turns[t]);
                if a.meta != b.meta {
                    println!("  meta followed {:?}\n  meta whole    {:?}", a.meta, b.meta);
                }
                let ids = |turn: &Turn| turn.blocks.iter().map(|b| b.id.clone()).collect::<Vec<_>>();
                let (ia, ib) = (ids(a), ids(b));
                println!("  only followed: {:?}", ia.iter().filter(|i| !ib.contains(i)).collect::<Vec<_>>());
                println!("  only whole:    {:?}", ib.iter().filter(|i| !ia.contains(i)).collect::<Vec<_>>());
                for (x, y) in a.blocks.iter().zip(&b.blocks) {
                    if x != y && x.id == y.id {
                        let short =
                            |v: &cotta_protocol::timeline::Block| serde_json::to_string(v).unwrap().chars().take(300).collect::<String>();
                        println!("  differs {}:\n    followed {}\n    whole    {}", x.id, short(x), short(y));
                        break;
                    }
                }
            }
        }
        println!("{path}: {} turns, {resets} resets while following", turns.len());
    }
    println!("\n{files} files, {turns_total} turns, {blocks_total} blocks, {mismatches} mismatches");
    for (kind, count) in kinds {
        println!("{count:>7}  {kind}");
    }
}
