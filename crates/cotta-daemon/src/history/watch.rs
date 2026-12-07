//! Watches Claude Code's transcripts folder and wakes the follower of a transcript that changed, so a running session's
//! events go out as soon as its lines are written (FSEvents on macOS, inotify on Linux). Without the folder or the
//! watch, followers poll.
use std::path::Path;
use std::sync::Arc;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};

use super::live::Live;

/// The session a changed path is the transcript of.
fn session_of(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?;
    name.strip_suffix(".jsonl")
}

/// Starts watching `projects`; None (and followers poll) when it cannot be watched, as before Claude Code first ran.
pub fn start(projects: &Path, live: Arc<Live>) -> Option<RecommendedWatcher> {
    let woken = live.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        for path in &event.paths {
            if let Some(id) = session_of(path) {
                woken.wake(id);
            }
        }
    })
    .ok()?;
    match watcher.watch(projects, RecursiveMode::Recursive) {
        Ok(()) => {
            live.set_watched(true);
            Some(watcher)
        }
        Err(failure) => {
            eprintln!("Not watching {}: {failure}; following transcripts by polling", projects.display());
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    #[tokio::test]
    async fn a_follower_hears_of_an_append_before_its_next_poll() {
        let projects = std::env::temp_dir().join(format!("cotta-watch-{}", rand::random::<u64>()));
        std::fs::create_dir_all(projects.join("-w")).unwrap();
        let path = projects.join("-w/s1.jsonl");
        std::fs::write(&path, "{\"type\":\"user\",\"uuid\":\"p1\",\"message\":{\"content\":\"one\"}}\n").unwrap();
        let live = Arc::new(Live::default());
        let _watcher = start(&projects, live.clone()).expect("watching");
        let follower = live.follow("s1", path.clone()).unwrap();
        let mut events = follower.lock().unwrap().subscribe();
        // Watching sets up asynchronously on macOS: give it a moment before writing.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let started = tokio::time::Instant::now();
        let line = r#"{"type":"assistant","uuid":"a1","parentUuid":"p1","message":{"id":"m1","content":[{"type":"text","text":"hi"}]}}"#;
        writeln!(std::fs::OpenOptions::new().append(true).open(&path).unwrap(), "{line}").unwrap();
        let heard = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv()).await;
        assert!(heard.is_ok(), "no event");
        let after = started.elapsed();
        assert!(
            after < crate::history::live::WATCHED_POLL_INTERVAL,
            "heard only from the poll, after {after:?}"
        );
        let _ = std::fs::remove_dir_all(projects);
    }
}
