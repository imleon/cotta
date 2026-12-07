//! Runs the server as the user's own background service, so it starts at login (or boot, with lingering) and comes back
//! after a crash. macOS: a LaunchAgent in the user's `gui/<uid>` domain. Linux: a systemd user unit. Both run as the
//! installing user and never need root, except Linux lingering, which the user enables themselves. A clean stop
//! (`cotta stop`, exit 0) is not restarted. The label, unit name and files are the TS daemon's, so the switchover
//! release replaces its service in place.
use std::path::{Path, PathBuf};

pub const LAUNCH_AGENT_LABEL: &str = "io.github.imleon.cotta";
pub const SYSTEMD_UNIT: &str = "cotta.service";
/// Cotta settings in effect at install that the service passes on to the server.
pub const SERVICE_ENV_KEYS: &[&str] = &["COTTA_CLOUD_URL", "COTTA_PORT"];

pub struct ServiceSpec {
    /// Starts the server in the foreground, e.g. `[~/.cotta/current/bin/cotta, start, --foreground]`.
    pub command: Vec<String>,
    pub environment: Vec<(String, String)>,
    pub log_path: PathBuf,
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn launch_agent_plist(spec: &ServiceSpec) -> String {
    let command: Vec<String> = spec
        .command
        .iter()
        .map(|v| format!("      <string>{}</string>", xml_escape(v)))
        .collect();
    let environment: Vec<String> = spec
        .environment
        .iter()
        .map(|(k, v)| format!("      <key>{}</key>\n      <string>{}</string>", xml_escape(k), xml_escape(v)))
        .collect();
    let log = xml_escape(&spec.log_path.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>{LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
{}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
{}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>StandardOutPath</key>
    <string>{log}</string>
    <key>StandardErrorPath</key>
    <string>{log}</string>
  </dict>
</plist>
"#,
        command.join("\n"),
        environment.join("\n")
    )
}

/// systemd quoting: each argument in double quotes, with `\`, `"`, `$` and `%` escaped.
fn systemd_quote(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "$$")
            .replace('%', "%%")
    )
}

pub fn systemd_unit(spec: &ServiceSpec) -> String {
    let command: Vec<String> = spec.command.iter().map(|v| systemd_quote(v)).collect();
    let environment: Vec<String> = spec
        .environment
        .iter()
        .map(|(k, v)| format!("Environment={}", systemd_quote(&format!("{k}={v}"))))
        .collect();
    let log = spec.log_path.to_string_lossy();
    format!(
        "[Unit]
Description=Cotta daemon
After=network-online.target
Wants=network-online.target

[Service]
ExecStart={}
{}
Restart=on-failure
RestartSec=10
StandardOutput=append:{log}
StandardError=append:{log}

[Install]
WantedBy=default.target
",
        command.join(" "),
        environment.join("\n")
    )
}

pub struct Output {
    /// None when the command could not run.
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Runs `launchctl`, `systemctl` and `loginctl`; tests pass their own.
pub trait Runner {
    fn run(&self, command: &str, args: &[&str]) -> Output;
}

pub struct System;

impl Runner for System {
    fn run(&self, command: &str, args: &[&str]) -> Output {
        match std::process::Command::new(command).args(args).output() {
            Ok(out) => Output {
                status: out.status.code(),
                stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
            },
            Err(error) => Output {
                status: None,
                stdout: String::new(),
                stderr: error.to_string(),
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Launchd,
    Systemd,
    None,
}

pub struct Platform {
    pub kind: Kind,
    /// Where the service definition lives.
    pub file: PathBuf,
}

pub fn platform(user_home: &Path, runner: &dyn Runner) -> Platform {
    if cfg!(target_os = "macos") {
        return Platform {
            kind: Kind::Launchd,
            file: user_home.join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist")),
        };
    }
    let file = user_home.join(".config/systemd/user").join(SYSTEMD_UNIT);
    // A user manager answers `is-system-running` (any state); without one (containers, no login session) it fails.
    let probe = runner.run("systemctl", &["--user", "is-system-running"]);
    let text = format!("{}{}", probe.stdout, probe.stderr).to_lowercase();
    let reachable = probe.status.is_some()
        && !["failed to connect", "not been booted", "no medium"]
            .iter()
            .any(|s| text.contains(s));
    Platform {
        kind: if reachable { Kind::Systemd } else { Kind::None },
        file,
    }
}

fn launchd_domain() -> String {
    // SAFETY: getuid cannot fail.
    format!("gui/{}", unsafe { libc::getuid() })
}

fn failure(what: &str, out: &Output) -> String {
    let detail = out.stderr.trim();
    if detail.is_empty() {
        format!("{what} failed: exit {}", out.status.map_or("?".into(), |s| s.to_string()))
    } else {
        format!("{what} failed: {detail}")
    }
}

/// Writes the service definition and (re)starts it.
pub fn install(spec: &ServiceSpec, platform: &Platform, runner: &dyn Runner, user: &str) -> i32 {
    if let Some(parent) = spec.log_path.parent() {
        let _ = crate::home::private_dir(parent);
    }
    let write = |text: String| -> std::io::Result<()> {
        std::fs::create_dir_all(platform.file.parent().unwrap_or(Path::new("/")))?;
        std::fs::write(&platform.file, text)
    };
    match platform.kind {
        Kind::Launchd => {
            if let Err(error) = write(launch_agent_plist(spec)) {
                eprintln!("Could not write {}: {error}", platform.file.display());
                return 1;
            }
            let domain = launchd_domain();
            // Replace any loaded copy so the new definition takes effect.
            runner.run("launchctl", &["bootout", &format!("{domain}/{LAUNCH_AGENT_LABEL}")]);
            let loaded = runner.run("launchctl", &["bootstrap", &domain, &platform.file.to_string_lossy()]);
            if loaded.status != Some(0) {
                eprintln!("{}", failure("launchctl bootstrap", &loaded));
                return 1;
            }
            println!(
                "Installed LaunchAgent {}; Cotta starts at login and restarts if it crashes.",
                platform.file.display()
            );
            0
        }
        Kind::Systemd => {
            if let Err(error) = write(systemd_unit(spec)) {
                eprintln!("Could not write {}: {error}", platform.file.display());
                return 1;
            }
            for args in [
                &["--user", "daemon-reload"][..],
                &["--user", "enable", SYSTEMD_UNIT],
                &["--user", "restart", SYSTEMD_UNIT],
            ] {
                let result = runner.run("systemctl", args);
                if result.status != Some(0) {
                    eprintln!("{}", failure(&format!("systemctl {}", args.join(" ")), &result));
                    return 1;
                }
            }
            println!(
                "Installed systemd user service {}; Cotta starts with your user session and restarts if it crashes.",
                platform.file.display()
            );
            let linger = runner.run("loginctl", &["show-user", user, "--property=Linger", "--value"]);
            if linger.stdout.trim() != "yes" {
                println!("Without lingering, systemd stops user services when you log out (an SSH session ending counts).");
                println!("To keep Cotta running after logout and start it at boot, run once: sudo loginctl enable-linger {user}");
            }
            0
        }
        Kind::None => {
            eprintln!("No service manager is available here (no launchd, and no systemd user session).");
            eprintln!("Run `cotta start` instead; it runs in the background but stops on reboot and is not restarted after a crash.");
            1
        }
    }
}

/// Stops the service and removes its definition; a missing service is not an error.
pub fn uninstall(platform: &Platform, runner: &dyn Runner) -> i32 {
    match platform.kind {
        Kind::Launchd => {
            runner.run("launchctl", &["bootout", &format!("{}/{LAUNCH_AGENT_LABEL}", launchd_domain())]);
        }
        Kind::Systemd => {
            runner.run("systemctl", &["--user", "disable", "--now", SYSTEMD_UNIT]);
        }
        Kind::None => {}
    }
    if !platform.file.exists() {
        println!("No Cotta service is installed.");
        return 0;
    }
    let _ = std::fs::remove_file(&platform.file);
    if platform.kind == Kind::Systemd {
        runner.run("systemctl", &["--user", "daemon-reload"]);
    }
    println!("Removed {}.", platform.file.display());
    0
}

pub enum Started {
    /// The service is starting the server.
    Yes,
    /// No service to start it: the caller starts the server itself.
    NoService,
    Failed,
}

/// Starts the server through its installed service, so launchd or systemd keeps managing it (a server spawned by
/// `cotta start` would die with whatever ran it, such as a CI job). The server must not be running.
pub fn start(platform: &Platform, runner: &dyn Runner) -> Started {
    if platform.kind == Kind::None || !platform.file.exists() {
        return Started::NoService;
    }
    if platform.kind == Kind::Launchd {
        let domain = launchd_domain();
        let target = format!("{domain}/{LAUNCH_AGENT_LABEL}");
        let loaded = runner.run("launchctl", &["print", &target]).status == Some(0);
        // Loading runs it (RunAtLoad); a loaded one that stopped cleanly is started again.
        let file = platform.file.to_string_lossy();
        let args = if loaded {
            vec!["kickstart", target.as_str()]
        } else {
            vec!["bootstrap", domain.as_str(), &file]
        };
        let result = runner.run("launchctl", &args);
        if result.status != Some(0) {
            eprintln!("{}", failure(&format!("launchctl {}", args[0]), &result));
            return Started::Failed;
        }
        return Started::Yes;
    }
    if runner.run("systemctl", &["--user", "is-enabled", SYSTEMD_UNIT]).stdout.trim() != "enabled" {
        return Started::NoService;
    }
    let result = runner.run("systemctl", &["--user", "start", SYSTEMD_UNIT]);
    if result.status != Some(0) {
        eprintln!("{}", failure(&format!("systemctl --user start {SYSTEMD_UNIT}"), &result));
        return Started::Failed;
    }
    Started::Yes
}

pub fn status(platform: &Platform, runner: &dyn Runner) -> i32 {
    if !platform.file.exists() {
        println!(
            "{}",
            if platform.kind == Kind::None {
                "No service manager is available here; use `cotta start`."
            } else {
                "No Cotta service is installed. Run `cotta service install`."
            }
        );
        return 3;
    }
    match platform.kind {
        Kind::Launchd => {
            let loaded = runner.run("launchctl", &["print", &format!("{}/{LAUNCH_AGENT_LABEL}", launchd_domain())]);
            let state = loaded
                .stdout
                .lines()
                .find_map(|l| l.trim().strip_prefix("state = ").map(str::to_owned));
            let shown = if loaded.status == Some(0) {
                format!("loaded{}", state.map(|s| format!(" ({s})")).unwrap_or_default())
            } else {
                "not loaded".into()
            };
            println!("LaunchAgent {}: {shown}", platform.file.display());
            if loaded.status == Some(0) { 0 } else { 3 }
        }
        Kind::Systemd => {
            let active = runner
                .run("systemctl", &["--user", "is-active", SYSTEMD_UNIT])
                .stdout
                .trim()
                .to_owned();
            let shown = if active.is_empty() { "unknown" } else { active.as_str() };
            println!("systemd user service {}: {shown}", platform.file.display());
            if active == "active" { 0 } else { 3 }
        }
        Kind::None => {
            println!(
                "Service definition {} exists, but no service manager is available here.",
                platform.file.display()
            );
            3
        }
    }
}

/// The service's environment: the detected PATH (or this process's), plus the Cotta settings in effect now.
pub fn service_environment(detected_path: Option<&str>) -> Vec<(String, String)> {
    let path = detected_path
        .map(str::to_owned)
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_else(|| "/usr/bin:/bin".into());
    let mut environment = vec![("PATH".to_owned(), path)];
    for key in SERVICE_ENV_KEYS {
        if let Some(value) = std::env::var(key).ok().filter(|v| !v.is_empty()) {
            environment.push(((*key).to_owned(), value));
        }
    }
    environment
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    struct Recorder(RefCell<Vec<String>>, fn(&str, &[&str]) -> Output);

    impl Runner for Recorder {
        fn run(&self, command: &str, args: &[&str]) -> Output {
            self.0.borrow_mut().push(format!("{command} {}", args.join(" ")));
            (self.1)(command, args)
        }
    }

    fn ok(_: &str, _: &[&str]) -> Output {
        Output {
            status: Some(0),
            stdout: String::new(),
            stderr: String::new(),
        }
    }

    fn spec() -> ServiceSpec {
        ServiceSpec {
            command: vec!["/home/u/.cotta/current/bin/cotta".into(), "start".into(), "--foreground".into()],
            environment: vec![("PATH".into(), "/a b:/c&d".into())],
            log_path: "/home/u/.cotta/cotta.log".into(),
        }
    }

    #[test]
    fn the_plist_and_unit_match_the_ts_daemons() {
        let plist = launch_agent_plist(&spec());
        assert!(plist.contains("<string>io.github.imleon.cotta</string>"));
        assert!(plist.contains("      <string>--foreground</string>\n    </array>"));
        assert!(plist.contains("      <key>PATH</key>\n      <string>/a b:/c&amp;d</string>"));
        assert!(plist.contains("<key>SuccessfulExit</key>\n      <false/>"));
        let unit = systemd_unit(&spec());
        assert!(unit.contains("ExecStart=\"/home/u/.cotta/current/bin/cotta\" \"start\" \"--foreground\"\n"));
        assert!(unit.contains("Environment=\"PATH=/a b:/c&d\"\n"));
        assert!(unit.contains("StandardOutput=append:/home/u/.cotta/cotta.log\n"));
        assert_eq!(systemd_quote("a$b%c\"d\\"), r#""a$$b%%c\"d\\""#);
    }

    #[test]
    fn installs_a_systemd_unit_and_mentions_lingering() {
        let dir = std::env::temp_dir().join(format!("cotta-service-{}", rand::random::<u64>()));
        let platform = Platform {
            kind: Kind::Systemd,
            file: dir.join("cotta.service"),
        };
        let runner = Recorder(RefCell::new(vec![]), ok);
        assert_eq!(install(&spec(), &platform, &runner, "u"), 0);
        assert!(std::fs::read_to_string(&platform.file).unwrap().starts_with("[Unit]"));
        assert_eq!(
            runner.0.borrow().as_slice(),
            [
                "systemctl --user daemon-reload",
                "systemctl --user enable cotta.service",
                "systemctl --user restart cotta.service",
                "loginctl show-user u --property=Linger --value",
            ]
        );
        assert_eq!(uninstall(&platform, &runner), 0);
        assert!(!platform.file.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn starts_a_loaded_launch_agent_by_kickstart() {
        let dir = std::env::temp_dir().join(format!("cotta-service-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&dir).unwrap();
        let platform = Platform {
            kind: Kind::Launchd,
            file: dir.join("agent.plist"),
        };
        let runner = Recorder(RefCell::new(vec![]), ok);
        assert!(matches!(start(&platform, &runner), Started::NoService));
        std::fs::write(&platform.file, "").unwrap();
        assert!(matches!(start(&platform, &runner), Started::Yes));
        assert!(runner.0.borrow()[1].starts_with("launchctl kickstart gui/"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
