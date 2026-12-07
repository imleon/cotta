//! Runs a turn of a new session through the session manager with the real Claude Code, approving what it asks, and
//! prints what the session's watchers would get: `cargo run --example session_turn -- <cwd> <prompt> [model]`. A
//! development check of the runtime against the real thing.
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cotta_daemon::history::live::Live;
use cotta_daemon::history::sessions::claude_projects_dir;
use cotta_daemon::runtime::session::{Config, Manager};
use cotta_protocol::sessions::{PermissionChoice, PermissionDecision, SessionPhase, SubmitTurn, TurnOptions};
use cotta_protocol::timeline::TimelineEvent;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let cwd = PathBuf::from(args.next().expect("a working directory"));
    let prompt = args.next().expect("a prompt");
    let model = args.next();
    let scratch = std::env::temp_dir().join("cotta-example");
    let live = Arc::new(Live::default());
    let manager = Manager::new(
        Config {
            shim: vec![
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../target/debug/cotta-shim")
                    .to_string_lossy()
                    .into_owned(),
            ],
            socket_dir: cotta_daemon::runtime::shim::socket_dir(&scratch)?,
            projects_dir: claude_projects_dir(),
            env: cotta_daemon::env::login_session_environment(None),
            claude: None,
            idle_close: Duration::from_secs(1),
            records: None,
            settings: None,
        },
        live.clone(),
    );
    let started = Instant::now();
    let turn = SubmitTurn {
        turn_id: uuid::Uuid::new_v4().to_string(),
        text: prompt,
        turn_options: TurnOptions {
            model,
            ..TurnOptions::default()
        },
    };
    let accepted = manager.create(&cwd, turn).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let id = accepted.session_id;
    println!("{:>6.2}s session {id}, turn {}", started.elapsed().as_secs_f64(), accepted.turn_id);
    let follower = live.follow(&id, live.path(&id).unwrap())?;
    let mut events = follower.lock().unwrap().subscribe();
    let mut deltas = 0;
    loop {
        let Ok(Ok((seq, event))) = tokio::time::timeout(Duration::from_secs(120), events.recv()).await else {
            break;
        };
        let t = started.elapsed().as_secs_f64();
        match &*event {
            TimelineEvent::BlockDelta { .. } => deltas += 1,
            TimelineEvent::Block { block, .. } => println!(
                "{t:>6.2}s #{seq} block {} {}",
                block.id,
                serde_json::to_string(&block.content)?.chars().take(90).collect::<String>()
            ),
            TimelineEvent::TurnMeta { turn } => println!("{t:>6.2}s #{seq} turn {} {:?}", turn.turn_id, turn.status),
            TimelineEvent::Reset => println!("{t:>6.2}s #{seq} reset"),
            TimelineEvent::State { state } => {
                println!(
                    "{t:>6.2}s #{seq} state {:?} owner {:?} pending {} context {:?} error {:?}",
                    state.phase,
                    state.owner,
                    state.pending_approvals.len(),
                    state.context_usage.as_ref().map(|c| c.total_tokens),
                    state.last_error
                );
                for approval in &state.pending_approvals {
                    println!("        approving {} ({})", approval.tool_name, approval.tool_use_id);
                    let allow = PermissionDecision {
                        decision: PermissionChoice::Allow,
                        message: None,
                    };
                    manager
                        .decide(&id, &approval.request_id, allow)
                        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
                }
                if state.phase == SessionPhase::Idle && state.owner.is_none() {
                    break;
                }
            }
        }
    }
    println!(
        "{deltas} deltas; streaming left: {:?}",
        follower.lock().unwrap().streaming().map(|s| &s.1.id)
    );
    Ok(())
}
