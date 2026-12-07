//! Runs one turn of a real Claude Code through a shim and the control protocol, approving every permission request:
//! `cargo run --example claude_session -- <cwd> <prompt> [model]`. A development check of the runtime's lower layers
//! against the real thing; it starts a new session in `<cwd>` (its transcript goes where Claude Code keeps them).
use std::path::PathBuf;
use std::time::{Duration, Instant};

use cotta_daemon::runtime::claude::{self, Claude, Incoming};
use cotta_daemon::runtime::shim;
use serde_json::json;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let cwd = PathBuf::from(args.next().expect("a working directory"));
    let prompt = args.next().expect("a prompt");
    let model = args.next();
    let session_id = uuid::Uuid::new_v4().to_string();
    let target = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/debug/cotta-shim");
    let options = claude::Options {
        session_id: session_id.clone(),
        resume: false,
        cwd: cwd.clone(),
        permission_mode: "default".into(),
        model,
        effort: None,
    };
    let env = claude::environment(cotta_daemon::env::login_session_environment(None));
    let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone()).unwrap_or_default();
    let command = cotta_daemon::env::find_on_path("claude", &path).expect("claude on PATH");
    let launch = shim::Launch {
        shim: vec![target.to_string_lossy().into_owned()],
        socket_dir: shim::socket_dir(&std::env::temp_dir().join("cotta-example"))?,
        cwd,
        env,
        command,
        args: claude::arguments(&options),
    };
    let started = Instant::now();
    let (claude, mut incoming) = Claude::start(&launch).await?;
    println!(
        "{:>6.2}s started, session {session_id}, pid {:?}",
        started.elapsed().as_secs_f64(),
        claude.pid()
    );
    let init = claude.initialize().await?;
    println!(
        "{:>6.2}s initialized: {} models, {} commands",
        started.elapsed().as_secs_f64(),
        init["models"].as_array().map_or(0, Vec::len),
        init["commands"].as_array().map_or(0, Vec::len)
    );
    let turn_id = uuid::Uuid::new_v4().to_string();
    println!("turn {turn_id}");
    claude.send_user(
        &json!({ "type": "user", "session_id": "", "parent_tool_use_id": null, "uuid": turn_id,
                              "entrypoint": "cotta", "message": { "role": "user", "content": prompt } }),
    );
    let mut deltas = 0;
    while let Some(event) = tokio::time::timeout(Duration::from_secs(120), incoming.recv()).await? {
        let t = started.elapsed().as_secs_f64();
        match event {
            Incoming::Message { seq, value } => {
                let kind = value["type"].as_str().unwrap_or("?");
                if kind == "stream_event" {
                    deltas += 1;
                } else {
                    println!(
                        "{t:>6.2}s #{seq} {kind}{}",
                        value["subtype"].as_str().map(|s| format!(":{s}")).unwrap_or_default()
                    );
                }
                claude.handled(seq);
                if kind == "result" {
                    let usage = claude.context_usage().await?;
                    println!("{t:>6.2}s context: {} of {} tokens", usage["totalTokens"], usage["maxTokens"]);
                    break;
                }
            }
            Incoming::Permission { request_id, request } => {
                println!(
                    "{t:>6.2}s permission for {} ({}): allowing",
                    request["tool_name"], request["tool_use_id"]
                );
                claude.respond(&request_id, Ok(json!({ "behavior": "allow", "updatedInput": request["input"] })));
            }
            Incoming::Cancelled { request_id } => println!("{t:>6.2}s cancelled {request_id}"),
            Incoming::Ended { reason, .. } => {
                println!("{t:>6.2}s ended: {reason}");
                return Ok(());
            }
        }
    }
    println!("{deltas} stream events; acknowledged up to #{}", claude.acknowledged());
    claude.close(Duration::from_secs(2));
    while let Some(event) = incoming.recv().await {
        if let Incoming::Ended { reason, .. } = event {
            println!("{:>6.2}s {reason}", started.elapsed().as_secs_f64());
            break;
        }
    }
    Ok(())
}
