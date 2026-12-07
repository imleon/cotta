//! Projects transcripts and checks the projection holds up: `cargo run --example timeline -- <file.jsonl>…`. For each
//! file: the turn and block counts; that the JSON reads back into the contract types; that following the file line by
//! line (as a running session is followed) gives the same timeline as reading it whole; and that each turn projected
//! alone from its byte range in the offset index (as a page is) is the same turn. For the maintainer's own
//! transcripts; nothing of them is kept.
use std::collections::BTreeMap;

use cotta_daemon::history::index::{Entry, project_page, scan};
use cotta_daemon::history::{Timeline, parse_lines};
use cotta_protocol::timeline::{Block, BlockContent, Turn};

fn short(block: &Block) -> String {
    serde_json::to_string(block).unwrap().chars().take(300).collect()
}

/// Where two timelines first differ, for a report.
fn difference(label: &str, a: &[Turn], b: &[Turn]) {
    let Some(t) = a.iter().zip(b).position(|(x, y)| x != y) else {
        println!("  {label}: {} turns vs {}", a.len(), b.len());
        return;
    };
    let (x, y) = (&a[t], &b[t]);
    println!("  {label}: first difference at turn {t}");
    if x.meta != y.meta {
        println!("    meta {:?}\n    vs   {:?}", x.meta, y.meta);
    }
    let ids = |turn: &Turn| turn.blocks.iter().map(|b| b.id.clone()).collect::<Vec<_>>();
    let (ix, iy) = (ids(x), ids(y));
    println!("    only first:  {:?}", ix.iter().filter(|i| !iy.contains(i)).collect::<Vec<_>>());
    println!("    only second: {:?}", iy.iter().filter(|i| !ix.contains(i)).collect::<Vec<_>>());
    if let Some((p, q)) = x.blocks.iter().zip(&y.blocks).find(|(p, q)| p != q && p.id == q.id) {
        println!("    block {}:\n      {}\n      {}", p.id, short(p), short(q));
    }
}

fn main() {
    let mut kinds: BTreeMap<String, usize> = BTreeMap::new();
    let (mut files, mut turns_total, mut blocks_total, mut mismatches) = (0, 0, 0, 0);
    let (mut results_checked, mut results_bad) = (0, 0);
    for path in std::env::args().skip(1) {
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let lines = parse_lines(&bytes);
        let whole = Timeline::new(&lines);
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

        // Followed line by line, starting from nothing; a fork means reading what there is again.
        let mut followed = Timeline::new(&[]);
        let mut resets = 0;
        for (i, line) in lines.iter().enumerate() {
            if followed.append(std::slice::from_ref(line)).is_none() {
                resets += 1;
                followed = Timeline::new(&lines[..=i]);
            }
        }
        let mut bad = false;
        if followed.turns() != turns {
            bad = true;
            println!("MISMATCH {path}: followed line by line");
            difference("followed vs whole", followed.turns(), turns);
        }

        // Each turn alone, from its byte range, as a page of one.
        let index = scan(&bytes);
        let paged: Vec<Turn> = index
            .turns
            .iter()
            .enumerate()
            .flat_map(|(i, range)| {
                let slice = &bytes[range.start as usize..range.end as usize];
                project_page(slice, range.start, &index.context, i + 1 == index.turns.len(), false)
            })
            .collect();
        if paged != turns {
            bad = true;
            println!("MISMATCH {path}: paged one turn at a time");
            difference("paged vs whole", &paged, turns);
        }

        // Every result read whole from its turn's range is the one the preview stands for.
        let entry = Entry {
            session_id: String::new(),
            path: path.clone().into(),
            consumed: index.consumed,
            turns: index.turns.clone(),
            context: index.context.clone(),
            summary: index.summary.clone(),
        };
        for turn in turns {
            for block in &turn.blocks {
                let BlockContent::ToolCall(call) = &block.content else { continue };
                let Some(result) = &call.result else { continue };
                let full = entry.result(&turn.meta.turn_id, &block.id).unwrap();
                let fits = full.as_ref().is_some_and(|f| {
                    f.text.len() as u64 == result.bytes
                        && f.text.starts_with(result.preview.as_deref().unwrap_or(""))
                        && f.is_error == result.is_error
                });
                if !fits {
                    bad = true;
                    results_bad += 1;
                    println!(
                        "RESULT {path}: {} in turn {}: {:?}",
                        block.id,
                        turn.meta.turn_id,
                        full.map(|f| f.text.len())
                    );
                } else {
                    results_checked += 1;
                }
            }
        }
        mismatches += usize::from(bad);
        println!("{path}: {} turns, {resets} resets while following", turns.len());
    }
    println!("\n{files} files, {turns_total} turns, {blocks_total} blocks, {mismatches} mismatches");
    println!("{results_checked} full results match their previews, {results_bad} do not");
    for (kind, count) in kinds {
        println!("{count:>7}  {kind}");
    }
}
