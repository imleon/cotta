//! A stand-in for Claude Code in the runtime's tests: speaks the stream-json control protocol and writes a transcript
//! the way Claude Code does, under `$CLAUDE_CONFIG_DIR/projects/<project folder>/<session>.jsonl`. What a turn does is
//! chosen by words in the prompt:
//!
//! - `approve`: asks to use Write (`can_use_tool`) and records the answer as the tool's result;
//! - `ask`: asks AskUserQuestion and records the answers;
//! - `hang`: waits until interrupted;
//! - `die`: exits (code 3) in the middle of the turn;
//! - anything else: streams "Hello" and settles.
//!
//! `$CLAUDE_CONFIG_DIR/modes.log` gets the permission mode each start is launched in (`launch <mode>`), and each one
//! set later (`set <mode>`).
use std::io::{BufRead, Write};
use std::path::PathBuf;

use serde_json::{Value, json};

struct Fake {
    session_id: String,
    transcript: PathBuf,
    last_uuid: Option<String>,
    run: u64,
    messages: u64,
    requests: u64,
    stdin: std::io::Lines<std::io::StdinLock<'static>>,
}

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}

impl Fake {
    /// Unique across runs, as API message ids are.
    fn message_id(&self, n: u64) -> String {
        format!("msg_{}_{n}", self.run)
    }

    fn record(&mut self, mut line: Value) {
        let uuid = line["uuid"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("u-{}", rand_id()));
        line["uuid"] = json!(uuid);
        line["parentUuid"] = json!(self.last_uuid);
        line["sessionId"] = json!(self.session_id);
        line["cwd"] = json!(std::env::current_dir().unwrap());
        line["timestamp"] = json!("2026-12-07T00:00:00.000Z");
        std::fs::create_dir_all(self.transcript.parent().unwrap()).unwrap();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.transcript)
            .unwrap();
        writeln!(file, "{line}").unwrap();
        self.last_uuid = Some(uuid);
    }

    fn state(&self, state: &str) {
        emit(json!({ "type": "system", "subtype": "session_state_changed", "state": state, "session_id": self.session_id }));
    }

    /// Answers control requests until `until` says a line is the one awaited.
    fn read_until(&mut self, mut until: impl FnMut(&Value) -> bool) -> Option<Value> {
        while let Some(Ok(line)) = self.stdin.next() {
            let value: Value = serde_json::from_str(&line).unwrap();
            if until(&value) {
                return Some(value);
            }
            if value["type"] == "control_request" {
                let request = &value["request"];
                let response = match request["subtype"].as_str() {
                    Some("initialize") => {
                        json!({ "models": [{ "value": "fake", "displayName": "Fake", "description": "" }], "commands": [] })
                    }
                    Some("get_context_usage") => json!({ "totalTokens": 1200, "maxTokens": 200000, "percentage": 0.6 }),
                    Some("set_permission_mode") => {
                        log_mode(&format!("set {}", request["mode"].as_str().unwrap_or_default()));
                        emit(json!({ "type": "system", "subtype": "status", "permissionMode": request["mode"] }));
                        json!({})
                    }
                    _ => json!({}),
                };
                emit(json!({ "type": "control_response",
                             "response": { "subtype": "success", "request_id": value["request_id"], "response": response } }));
            }
        }
        None
    }

    fn assistant(&mut self, content: Value) -> String {
        self.messages += 1;
        let id = self.message_id(self.messages);
        let message = json!({ "id": id, "role": "assistant", "model": "fake", "content": content });
        self.record(json!({ "type": "assistant", "message": message }));
        emit(json!({ "type": "assistant", "message": message, "parent_tool_use_id": null, "session_id": self.session_id }));
        id
    }

    fn tool(&mut self, name: &str, input: Value, answer: impl FnOnce(&Value) -> String) {
        self.requests += 1;
        let tool_use_id = format!("toolu_{}", self.requests);
        let request_id = format!("req_{}", self.requests);
        emit(json!({ "type": "control_request", "request_id": request_id, "request": {
            "subtype": "can_use_tool", "tool_name": name, "input": input, "tool_use_id": tool_use_id,
            "permission_suggestions": [{ "type": "addRules", "rules": [{ "toolName": name }], "behavior": "allow", "destination": "session" }] } }));
        self.state("requires_action");
        self.assistant(json!([{ "type": "tool_use", "id": tool_use_id, "name": name, "input": input }]));
        let response = self
            .read_until(|v| v["type"] == "control_response" && v["response"]["request_id"] == request_id)
            .unwrap();
        self.state("running");
        let result = answer(&response["response"]["response"]);
        self.record(json!({ "type": "user", "message": { "role": "user",
            "content": [{ "type": "tool_result", "tool_use_id": tool_use_id, "content": result }] } }));
    }

    fn stream_text(&mut self, text: &str) {
        let id = self.message_id(self.messages + 1);
        emit(json!({ "type": "stream_event", "parent_tool_use_id": null,
                     "event": { "type": "message_start", "message": { "id": id } } }));
        emit(json!({ "type": "stream_event", "parent_tool_use_id": null,
                     "event": { "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } } }));
        for part in [&text[..2], &text[2..]] {
            emit(json!({ "type": "stream_event", "parent_tool_use_id": null,
                         "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": part } } }));
        }
        self.assistant(json!([{ "type": "text", "text": text }]));
    }

    fn result(&self, subtype: &str) {
        emit(json!({ "type": "result", "subtype": subtype, "is_error": subtype != "success", "session_id": self.session_id }));
        self.state("idle");
    }

    fn turn(&mut self, message: Value) {
        let text = message["message"]["content"].as_str().unwrap_or_default().to_owned();
        self.record(
            json!({ "type": "user", "uuid": message["uuid"], "entrypoint": message["entrypoint"],
                            "message": { "role": "user", "content": text } }),
        );
        self.state("running");
        if text.contains("die") {
            std::process::exit(3);
        }
        if text.contains("approve") {
            self.tool(
                "Write",
                json!({ "file_path": "/tmp/x", "content": "hi" }),
                |r| match r["behavior"].as_str() {
                    Some("allow") => format!("allowed{}", if r["updatedPermissions"].is_array() { " always" } else { "" }),
                    _ => format!("denied: {}", r["message"].as_str().unwrap_or_default()),
                },
            );
        }
        if text.contains("ask") {
            let input = json!({ "questions": [{ "question": "Which?", "options": [{ "label": "A" }, { "label": "B" }] }] });
            self.tool("AskUserQuestion", input, |r| match r["behavior"].as_str() {
                Some("allow") => format!("answers: {}", r["updatedInput"]["answers"]),
                _ => "declined".into(),
            });
        }
        if text.contains("hang") {
            let interrupt = self.read_until(|v| v["type"] == "control_request" && v["request"]["subtype"] == "interrupt");
            if let Some(interrupt) = interrupt {
                emit(json!({ "type": "control_response",
                             "response": { "subtype": "success", "request_id": interrupt["request_id"], "response": {} } }));
            }
            self.result("error_during_execution");
            return;
        }
        self.stream_text("Hello");
        self.result("success");
    }
}

fn log_mode(line: &str) {
    let config = PathBuf::from(std::env::var("CLAUDE_CONFIG_DIR").unwrap());
    std::fs::create_dir_all(&config).unwrap();
    let path = config.join("modes.log");
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
    writeln!(file, "{line}").unwrap();
}

fn rand_id() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos() as u64
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let session_id = args
        .windows(2)
        .find(|w| w[0] == "--session-id" || w[0] == "--resume")
        .map(|w| w[1].clone())
        .expect("a session id");
    let config = PathBuf::from(std::env::var("CLAUDE_CONFIG_DIR").expect("CLAUDE_CONFIG_DIR"));
    let folder: String = std::env::current_dir()
        .unwrap()
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let transcript = config.join("projects").join(folder).join(format!("{session_id}.jsonl"));
    let mode = args.windows(2).find(|w| w[0] == "--permission-mode").map_or("", |w| w[1].as_str());
    log_mode(&format!("launch {mode}"));
    // Resuming carries on the chain where the transcript left it.
    let last_uuid = std::fs::read_to_string(&transcript)
        .ok()
        .and_then(|t| t.lines().last().and_then(|l| serde_json::from_str::<Value>(l).ok()))
        .and_then(|l| l["uuid"].as_str().map(str::to_owned));
    let mut fake = Fake {
        session_id,
        transcript,
        last_uuid,
        run: rand_id(),
        messages: 0,
        requests: 0,
        stdin: std::io::stdin().lock().lines(),
    };
    while let Some(message) = fake.read_until(|v| v["type"] == "user") {
        fake.turn(message);
    }
}
