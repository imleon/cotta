//! The session manager against a fake Claude Code (examples/fake_claude.rs), as the TS live-turn manager's tests
//! drove it: turns, retries, streaming, approvals, questions, interrupts, a crash and the idle close.
use std::path::{Path, PathBuf};
use std::time::Duration;

use cotta_protocol::sessions::{
    PermissionChoice, PermissionDecision, QuestionAnswer, SessionOwner, SessionPhase, SessionState, SubmitTurn,
};
use cotta_protocol::timeline::TimelineEvent;

use super::*;
use crate::runtime::shim::tests::shim_program;

/// The fake Claude Code, built with the tests (`cargo test` builds examples), else built now.
fn fake_claude() -> String {
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../target"));
    let fake = target.join("debug/examples/fake_claude");
    if !fake.exists() {
        let status = std::process::Command::new(env!("CARGO"))
            .args(["build", "-q", "-p", "cotta-daemon", "--example", "fake_claude"])
            .status()
            .unwrap();
        assert!(status.success());
    }
    fake.to_string_lossy().into_owned()
}

struct Setup {
    dir: PathBuf,
    cwd: PathBuf,
    live: Arc<Live>,
    manager: Arc<Manager>,
}

impl Drop for Setup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A runtime that runs the fake Claude Code, which keeps its transcripts in `projects_dir` (a `projects` folder), and
/// its shims' sockets under `dir` (short: the socket path must fit).
pub(crate) fn config(dir: &Path, projects_dir: &Path, idle_close: Duration) -> Config {
    Config {
        shim: shim_program(),
        socket_dir: shim::socket_dir(dir).unwrap(),
        projects_dir: projects_dir.to_owned(),
        env: vec![
            ("PATH".into(), std::env::var("PATH").unwrap()),
            (
                "CLAUDE_CONFIG_DIR".into(),
                projects_dir.parent().unwrap().to_string_lossy().into_owned(),
            ),
        ],
        claude: Some(fake_claude()),
        idle_close,
        records: Some(dir.join("runtimes")),
        settings: None,
    }
}

fn setup(idle_close: Duration) -> Setup {
    let dir = PathBuf::from(format!("/tmp/cr-{:08x}", rand::random::<u32>()));
    let cwd = dir.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    let dir = dir.canonicalize().unwrap();
    let cwd = cwd.canonicalize().unwrap();
    let live = Arc::new(Live::default());
    let config = config(&dir, &dir.join("claude/projects"), idle_close);
    Setup {
        manager: Manager::new(config, live.clone()),
        live,
        dir,
        cwd,
    }
}

fn turn(text: &str) -> SubmitTurn {
    SubmitTurn {
        turn_id: uuid::Uuid::new_v4().to_string(),
        text: text.into(),
        turn_options: TurnOptions::default(),
    }
}

async fn until(manager: &Manager, session_id: &str, what: impl Fn(&SessionState) -> bool) -> SessionState {
    for _ in 0..500 {
        let state = manager.state(session_id);
        if what(&state) {
            return state;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never reached; last state {:?}", manager.state(session_id));
}

fn settled(state: &SessionState) -> bool {
    state.phase == SessionPhase::Idle && state.active_turn_id.is_none()
}

fn transcript(setup: &Setup, session_id: &str) -> String {
    std::fs::read_to_string(setup.live.path(session_id).unwrap()).unwrap_or_default()
}

#[tokio::test]
async fn runs_turns_streams_text_and_answers_retries() {
    let setup = setup(IDLE_CLOSE);
    let first = turn("hi");
    let accepted = setup.manager.create(&setup.cwd, first.clone()).await.unwrap();
    let id = accepted.session_id.clone();
    assert!(!accepted.replayed);
    let state = until(&setup.manager, &id, |s| settled(s) && s.context_usage.is_some()).await;
    assert_eq!(state.owner, Some(SessionOwner::Cotta));
    assert_eq!(state.context_usage.unwrap().total_tokens, 1200);
    // The client's turn id is the prompt's uuid.
    assert!(transcript(&setup, &id).contains(&first.turn_id));
    // A retry is answered as before, and runs nothing.
    assert!(setup.manager.submit(&id, None, first).await.unwrap().replayed);

    let follower = setup.live.follow(&id, setup.live.path(&id).unwrap()).unwrap();
    let mut events = follower.lock().unwrap().subscribe();
    let second = turn("again");
    setup.manager.submit(&id, None, second.clone()).await.unwrap();
    until(&setup.manager, &id, settled).await;
    let mut deltas = String::new();
    let mut phases = Vec::new();
    while let Ok(Ok((_, event))) = tokio::time::timeout(Duration::from_millis(500), events.recv()).await {
        match &*event {
            TimelineEvent::BlockDelta { turn_id, append, .. } => {
                assert_eq!(turn_id, &second.turn_id);
                deltas.push_str(append);
            }
            TimelineEvent::State { state } => phases.push(state.phase),
            _ => {}
        }
    }
    assert_eq!(deltas, "Hello");
    assert_eq!(phases.first(), Some(&SessionPhase::Busy));
    assert_eq!(phases.last(), Some(&SessionPhase::Idle));
    // Both turns are in the timeline, the streamed block replaced by the transcript's.
    let follower = follower.lock().unwrap();
    assert_eq!(follower.turns().len(), 2);
    assert!(follower.streaming().is_none());
}

#[tokio::test]
async fn approvals_wait_in_the_state_until_answered() {
    let setup = setup(IDLE_CLOSE);
    let id = setup.manager.create(&setup.cwd, turn("please approve")).await.unwrap().session_id;
    let state = until(&setup.manager, &id, |s| s.phase == SessionPhase::Waiting).await;
    let approval = &state.pending_approvals[0];
    assert_eq!(approval.tool_name, "Write");
    assert_eq!(approval.tool_use_id, "toolu_1");
    assert!(approval.suggestion.is_some());
    // Busy while it waits.
    assert_eq!(setup.manager.submit(&id, None, turn("more")).await, Err(RuntimeError::Busy));
    let allow = PermissionDecision {
        decision: PermissionChoice::AllowSuggestion,
        message: None,
    };
    setup.manager.decide(&id, &approval.request_id, allow.clone()).unwrap();
    assert_eq!(
        setup.manager.decide(&id, &approval.request_id, allow),
        Err(RuntimeError::RequestNotFound)
    );
    until(&setup.manager, &id, settled).await;
    assert!(transcript(&setup, &id).contains("allowed always"));

    setup.manager.submit(&id, None, turn("approve again")).await.unwrap();
    let state = until(&setup.manager, &id, |s| s.phase == SessionPhase::Waiting).await;
    let deny = PermissionDecision {
        decision: PermissionChoice::Deny,
        message: Some("not that file".into()),
    };
    setup.manager.decide(&id, &state.pending_approvals[0].request_id, deny).unwrap();
    until(&setup.manager, &id, settled).await;
    assert!(transcript(&setup, &id).contains("denied: not that file"));
}

#[tokio::test]
async fn questions_take_answers_that_fit() {
    let setup = setup(IDLE_CLOSE);
    let id = setup.manager.create(&setup.cwd, turn("ask me")).await.unwrap().session_id;
    let state = until(&setup.manager, &id, |s| s.phase == SessionPhase::Waiting).await;
    let request = state.pending_approvals[0].clone();
    assert_eq!(request.tool_name, "AskUserQuestion");
    let answer = |question: &str, tool_use_id: &str| QuestionAnswer {
        tool_use_id: tool_use_id.into(),
        answers: Some([(question.to_owned(), "B".to_owned())].into()),
        annotations: None,
    };
    // Not a permission request; not this tool call; not a question asked.
    let allow = PermissionDecision {
        decision: PermissionChoice::Allow,
        message: None,
    };
    assert_eq!(
        setup.manager.decide(&id, &request.request_id, allow),
        Err(RuntimeError::RequestNotFound)
    );
    assert_eq!(
        setup.manager.answer(&id, &request.request_id, answer("Which?", "toolu_9")),
        Err(RuntimeError::RequestNotFound)
    );
    assert_eq!(
        setup
            .manager
            .answer(&id, &request.request_id, answer("Where?", &request.tool_use_id)),
        Err(RuntimeError::InvalidAnswers)
    );
    setup
        .manager
        .answer(&id, &request.request_id, answer("Which?", &request.tool_use_id))
        .unwrap();
    until(&setup.manager, &id, settled).await;
    assert!(transcript(&setup, &id).contains(r#"answers: {\"Which?\":\"B\"}"#));
}

#[tokio::test]
async fn an_interrupt_ends_the_turn() {
    let setup = setup(IDLE_CLOSE);
    let id = setup.manager.create(&setup.cwd, turn("hang on")).await.unwrap().session_id;
    until(&setup.manager, &id, |s| s.phase == SessionPhase::Busy).await;
    setup.manager.interrupt(&id).await.unwrap();
    let state = until(&setup.manager, &id, settled).await;
    assert_eq!(state.last_error, None);
    assert_eq!(state.owner, Some(SessionOwner::Cotta));
}

#[tokio::test]
async fn a_crash_fails_the_turn_and_the_next_turn_resumes() {
    let setup = setup(IDLE_CLOSE);
    let id = setup.manager.create(&setup.cwd, turn("die now")).await.unwrap().session_id;
    let state = until(&setup.manager, &id, |s| settled(s) && s.owner.is_none()).await;
    assert!(state.last_error.unwrap().contains("code 3"), "the exit is told");
    assert!(!setup.live.running(&id));

    setup.manager.submit(&id, None, turn("hi")).await.unwrap();
    let state = until(&setup.manager, &id, settled).await;
    assert_eq!(state.last_error, None);
    // Resumed: one transcript, both prompts.
    assert_eq!(transcript(&setup, &id).matches("\"entrypoint\":\"cotta\"").count(), 2);
}

#[tokio::test]
async fn an_idle_claude_code_is_closed() {
    let setup = setup(Duration::from_millis(200));
    let options = SubmitTurn {
        turn_options: TurnOptions {
            permission_mode: Some("acceptEdits".into()),
            ..TurnOptions::default()
        },
        ..turn("hi")
    };
    let id = setup.manager.create(&setup.cwd, options).await.unwrap().session_id;
    let state = until(&setup.manager, &id, |s| settled(s) && s.owner.is_none()).await;
    assert_eq!(state.last_error, None);
    // The session's options outlive its Claude Code.
    assert_eq!(state.turn_options.permission_mode.as_deref(), Some("acceptEdits"));
}

#[tokio::test]
async fn plan_mode_starts_from_the_mode_before_it() {
    let setup = setup(Duration::from_millis(200));
    let first = SubmitTurn {
        turn_options: TurnOptions {
            permission_mode: Some("acceptEdits".into()),
            ..TurnOptions::default()
        },
        ..turn("hi")
    };
    let id = setup.manager.create(&setup.cwd, first).await.unwrap().session_id;
    until(&setup.manager, &id, |s| settled(s) && s.owner.is_none()).await;
    let plan = TurnOptions {
        permission_mode: Some("plan".into()),
        ..TurnOptions::default()
    };
    assert_eq!(
        setup.manager.set_options(&id, plan).turn_options.permission_mode.as_deref(),
        Some("plan")
    );
    setup.manager.submit(&id, None, turn("hi")).await.unwrap();
    until(&setup.manager, &id, settled).await;
    // Started in the mode before plan, then switched: Claude Code knows where ExitPlanMode goes back to.
    let modes = std::fs::read_to_string(setup.dir.join("claude/modes.log")).unwrap();
    assert_eq!(
        modes.lines().collect::<Vec<_>>(),
        ["launch acceptEdits", "launch acceptEdits", "set plan"]
    );
}

#[tokio::test]
async fn a_claude_code_outside_cotta_takes_the_session_over() {
    use crate::runtime::external::{ExternalSession, ExternalStatus};
    let setup = setup(IDLE_CLOSE);
    let id = setup.manager.create(&setup.cwd, turn("hang on")).await.unwrap().session_id;
    until(&setup.manager, &id, |s| s.phase == SessionPhase::Busy).await;
    let own = setup.manager.own_pids();
    assert_eq!(own.len(), 1);
    let outside = |status| ExternalSession {
        pid: 4242,
        status,
        background: false,
    };

    // Opened in a terminal and idle: shown as theirs only once Cotta's turn is over; it may run on.
    setup
        .manager
        .external_changed(vec![(id.clone(), Some(outside(ExternalStatus::Idle)))]);
    assert_eq!(setup.manager.state(&id).owner, Some(SessionOwner::Cotta));
    // Working there: Cotta's turn is failed and its Claude Code closed.
    setup
        .manager
        .external_changed(vec![(id.clone(), Some(outside(ExternalStatus::Busy)))]);
    let state = until(&setup.manager, &id, |s| {
        s.active_turn_id.is_none() && s.owner == Some(SessionOwner::External)
    })
    .await;
    assert_eq!(state.phase, SessionPhase::Busy);
    assert_eq!(state.last_error.as_deref(), Some(TAKEN_OVER));
    assert!(!setup.live.running(&id));
    assert_eq!(setup.manager.submit(&id, None, turn("mine")).await, Err(RuntimeError::External));
    for _ in 0..100 {
        if setup.manager.own_pids().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(setup.manager.own_pids().is_empty());

    // Let go: Cotta runs it again.
    setup.manager.external_changed(vec![(id.clone(), None)]);
    assert_eq!(setup.manager.state(&id).owner, None);
    setup.manager.submit(&id, None, turn("mine")).await.unwrap();
    let state = until(&setup.manager, &id, settled).await;
    assert_eq!((state.owner, state.last_error), (Some(SessionOwner::Cotta), None));

    // A session Cotta never ran is shown as held outside too.
    setup
        .manager
        .external_changed(vec![("other".into(), Some(outside(ExternalStatus::Waiting)))]);
    let other = setup.manager.state("other");
    assert_eq!((other.owner, other.phase), (Some(SessionOwner::External), SessionPhase::Waiting));
}

#[tokio::test]
async fn a_busy_session_outlives_the_daemon_and_is_taken_over() {
    let setup = setup(IDLE_CLOSE);
    let records = setup.dir.join("runtimes");
    let idle = setup.manager.create(&setup.cwd, turn("hi")).await.unwrap().session_id;
    let busy = setup.manager.create(&setup.cwd, turn("please approve")).await.unwrap().session_id;
    until(&setup.manager, &idle, settled).await;
    let before = until(&setup.manager, &busy, |s| s.phase == SessionPhase::Waiting).await;
    assert_eq!(std::fs::read_dir(&records).unwrap().count(), 2);

    // The daemon stops: the idle session closes, the busy one runs on under its shim.
    setup.manager.shutdown().await;
    assert!(!records.join(format!("{idle}.json")).exists());
    assert!(records.join(format!("{busy}.json")).exists());

    // The next daemon takes it over; the unanswered request comes again.
    let live = Arc::new(Live::default());
    let next = Manager::new(config(&setup.dir, &setup.dir.join("claude/projects"), IDLE_CLOSE), live.clone());
    assert_eq!(next.recover().await, 1);
    let state = until(&next, &busy, |s| s.phase == SessionPhase::Waiting).await;
    assert_eq!(state.active_turn_id, before.active_turn_id);
    assert_eq!(state.owner, Some(SessionOwner::Cotta));
    assert!(live.running(&busy));
    let approval = &state.pending_approvals[0];
    assert_eq!(approval.tool_use_id, before.pending_approvals[0].tool_use_id);
    let allow = PermissionDecision {
        decision: PermissionChoice::Allow,
        message: None,
    };
    next.decide(&busy, &approval.request_id, allow).unwrap();
    until(&next, &busy, settled).await;
    assert!(transcript(&setup, &busy).contains("allowed"));
    // A retry of the turn it took over is still answered as before.
    let retry = SubmitTurn {
        turn_id: before.active_turn_id.unwrap(),
        ..turn("please approve")
    };
    assert!(next.submit(&busy, None, retry).await.unwrap().replayed);

    // Idle now: the next shutdown closes it, and its record goes.
    next.shutdown().await;
    assert!(!records.join(format!("{busy}.json")).exists());
    assert_eq!(next.state(&busy).owner, None);
}
