//! Builds the session catalog from this machine's transcripts and prints how it groups them, and how long indexing
//! takes cold and warm: `cargo run --example catalog -- <scratch home>`. Prints no titles or prompts; the index goes
//! to the scratch home, never `~/.cotta`.
use std::time::Instant;

use cotta_daemon::history::sessions::{History, claude_projects_dir};
use cotta_daemon::home::Home;

fn main() -> anyhow::Result<()> {
    let root = std::env::args().nth(1).expect("a scratch home");
    let home = Home { root: root.into() };
    let _ = std::fs::remove_file(home.root.join("history.sqlite"));
    let history = History::open(&home, claude_projects_dir())?;
    let started = Instant::now();
    let catalog = history.catalog()?;
    let cold = started.elapsed();
    let started = Instant::now();
    history.catalog()?;
    let warm = started.elapsed();
    println!("{} sessions; cold {cold:.2?}, warm {warm:.2?}", catalog.len());
    let projects = history.projects(None, 100).map_err(|e| anyhow::anyhow!("{e:?}"))?;
    for project in &projects.items {
        let sessions = history
            .sessions(&project.project_id, None, 100)
            .map_err(|e| anyhow::anyhow!("{e:?}"))?;
        let worktrees: std::collections::BTreeSet<_> = sessions.items.iter().filter_map(|s| s.worktree.clone()).collect();
        let entrypoints: std::collections::BTreeSet<_> = sessions.items.iter().filter_map(|s| s.entrypoint.clone()).collect();
        let failed = sessions
            .items
            .iter()
            .filter(|s| s.activity == cotta_protocol::sessions::SessionActivity::Failed)
            .count();
        println!(
            "{:>4} sessions  {}  worktrees {worktrees:?}  entrypoints {entrypoints:?}  failed {failed}",
            project.session_count, project.path
        );
    }
    Ok(())
}
