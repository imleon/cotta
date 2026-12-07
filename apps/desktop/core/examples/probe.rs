//! Connects to This Mac's daemon the way the app does and reads through the API: a check of the core without a UI.
//! `COTTA_DESKTOP_CLI=<cotta command> cargo run -p cotta-core --example probe`
use std::sync::Arc;
use std::time::Duration;

use cotta_core::api::sessions::{PermissionChoice, PermissionDecision, QuestionAnswer};
use cotta_core::cli::DaemonCli;
use cotta_core::identity::{ClientIdentity, default_store};
use cotta_core::machine::{MachineOptions, spawn_machine};
use cotta_core::state::{Incompatible, MachineState, Setup};
use cotta_core::timeline::{SessionTimeline, decode_event};
use futures_util::StreamExt;

fn main() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let identity = Arc::new(ClientIdentity::load_or_create(default_store().as_ref()).unwrap());
    println!("client {}", identity.client_id);
    let cli = std::env::var_os("COTTA_DESKTOP_CLI")
        .map(Into::into)
        .unwrap_or_else(cotta_core::paths::installed_cli);
    // The app's own sign-in to the account (sign in with the app first): its grant opens the daemon's sessions.
    let cloud = cotta_core::cloud::Cloud::new(
        cotta_core::cloud::cloud_url(),
        cotta_core::identity::store_for("cloud-token"),
        "Cotta (probe)".into(),
        identity.client_id.clone(),
        identity.public_key.clone(),
        Arc::new(|url| println!("open {url}")),
    );
    let machine = spawn_machine(
        runtime.handle(),
        identity,
        MachineOptions {
            cli: DaemonCli::local(cli),
            label: "This Mac".into(),
            known_file: cotta_core::paths::data_dir().join("machines/local.json"),
            start_args: vec!["start".into()],
            release: None,
            register_name: None,
            open_url: Arc::new(|url| println!("open {url}")),
            account: cloud,
        },
    );
    runtime.block_on(async move {
        let mut state = machine.state.clone();
        let client = loop {
            let current = state.borrow_and_update().clone();
            println!("state {current:?}");
            match current {
                MachineState::Ready { client, .. } => break client,
                MachineState::Checking
                | MachineState::Setup(Setup::Installing { .. } | Setup::Registering { .. })
                | MachineState::Incompatible(Incompatible::Updating { .. }) => state.changed().await.unwrap(),
                MachineState::Unreachable(u) if u.starting || u.retry_at.is_some() => state.changed().await.unwrap(),
                _ => return,
            }
        };
        // PROBE_SESSION=<id>: print that session's state; with PROBE_DENY=1, deny what it waits on.
        if let Ok(id) = std::env::var("PROBE_SESSION") {
            let state = client.session(&id).await.unwrap();
            println!("{state:#?}");
            // PROBE_SEND=<text>: send it as the session's next turn.
            if let Ok(text) = std::env::var("PROBE_SEND") {
                println!("send {:?}", client.send_turn(&id, &text, None).await);
                return;
            }
            if std::env::var("PROBE_DENY").is_ok() {
                for request in &state.pending_approvals {
                    let answer = if request.tool_name == "AskUserQuestion" {
                        let decline = QuestionAnswer {
                            tool_use_id: request.tool_use_id.clone(),
                            answers: None,
                            annotations: None,
                        };
                        client.answer_question(&id, &request.request_id, &decline).await
                    } else {
                        let deny = PermissionDecision {
                            decision: PermissionChoice::Deny,
                            message: Some("test only".into()),
                        };
                        client.answer_permission(&id, &request.request_id, &deny).await
                    };
                    println!("deny {}: {answer:?}", request.request_id);
                }
            }
            return;
        }
        let info = client.info().await.unwrap();
        println!("daemon {} api {:?}", info.version, info.api_versions);
        let projects = client.projects(None).await.unwrap();
        println!("{} projects", projects.items.len());
        for project in projects.items.iter().take(5) {
            let sessions = client.sessions(&project.project_id, 3, None).await.unwrap();
            println!("  {} ({} sessions shown)", project.name, sessions.items.len());
        }
        let Some(project) = projects.items.first() else { return };
        let sessions = client.sessions(&project.project_id, 1, None).await.unwrap();
        let Some(session) = sessions.items.first() else { return };
        let id = &session.session_id;
        let page = client.timeline(id, None).await.unwrap();
        let seq = page.seq.clone();
        let mut timeline = SessionTimeline::new(id.clone(), page, client.session(id).await.unwrap());
        let blocks: usize = timeline.turns.iter().map(|t| t.blocks.len()).sum();
        println!(
            "session {:?} — {} turns, {} blocks, seq {}, phase {:?}, older page: {}",
            session.title,
            timeline.turns.len(),
            blocks,
            seq,
            timeline.state.phase,
            timeline.older.is_some()
        );
        let mut events = client.events(&format!("/api/v2/sessions/{id}/events"), Some(seq)).await.unwrap();
        let read = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(event) = events.next().await {
                let event = event.unwrap();
                println!("event id={:?} → {:?}", event.id, timeline.apply(decode_event(&event.data).unwrap()));
            }
        });
        let _ = read.await;
        println!("stream open, quiet for 3 s (nothing running)");
    });
}
