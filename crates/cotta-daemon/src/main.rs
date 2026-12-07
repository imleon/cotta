use clap::{Parser, Subcommand};
use cotta_daemon::home::Home;
use cotta_daemon::{cli_direct, cloud, control, env};

/// Cotta: lets your Cotta apps use Claude Code on this machine. `COTTA_HOME` moves its files away from `~/.cotta`.
#[derive(Parser)]
#[command(name = "cotta", version = cotta_daemon::server::version(), disable_version_flag = true)]
struct Cli {
    /// Print the version.
    #[arg(short = 'v', long = "version")]
    version: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Start the server: through its service when installed, else in the background (-f: in this terminal).
    Start {
        #[arg(short, long)]
        foreground: bool,
    },
    /// Stop the running server (its service does not restart it).
    Stop,
    /// Stop, then start as above.
    Restart,
    /// Show whether the server is running (--json: for clients such as the app).
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Show this machine's identity fingerprint.
    Identity,
    /// Register this machine to a Cotta account: prints a link to approve it in a signed-in browser.
    Register {
        /// The cloud to register with (default: COTTA_CLOUD_URL, else Cotta's).
        #[arg(long)]
        cloud: Option<String>,
        /// The machine's name in the account (default: its host name).
        #[arg(long)]
        name: Option<String>,
        /// Register again though registered (the account lost this machine).
        #[arg(long)]
        replace: bool,
    },
    /// Let the account's apps reach this machine directly at an address of it, or stop that.
    #[command(after_help = cli_direct::CONNECT_HELP)]
    Connect {
        /// The address the apps connect to (an IP or host name of this machine).
        #[arg(long, conflicts_with = "remove")]
        listen: Option<String>,
        /// The port all listeners share.
        #[arg(long, requires = "listen")]
        port: Option<u16>,
        /// An interface, or an address on it, to stop listening on.
        #[arg(long)]
        remove: Option<String>,
    },
    /// Where direct connections listen (`status`, the default), or `off` for loopback only.
    Listen {
        #[arg(value_parser = ["status", "off"], default_value = "status")]
        action: String,
    },
    /// Detect the environment the server runs tools with (from your login shell), or show it.
    Env {
        #[arg(value_parser = ["detect", "show"], default_value = "show")]
        action: String,
    },
    /// Run the server as your login service (LaunchAgent / systemd user unit).
    Service {
        #[arg(value_parser = ["install", "uninstall", "status"], default_value = "status")]
        action: String,
    },
    /// Stop, delete ~/.cotta and the cotta command.
    Uninstall {
        #[arg(short, long)]
        yes: bool,
    },
    /// Prints the environment for `cotta env detect`, from inside the login shell.
    #[command(name = env::PROBE_COMMAND, hide = true)]
    EnvProbe { a: String, b: String },
}

/// The port while `direct.json` names none: `COTTA_PORT` (a development server), else the default.
fn default_port() -> u16 {
    std::env::var("COTTA_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(cotta_daemon::DEFAULT_DIRECT_PORT)
}

fn main() -> std::process::ExitCode {
    // `cotta shim …` is the shim that holds a session's Claude Code (or a terminal) for the daemon: its arguments go to
    // it verbatim, before any parsing here (crates/cotta-shim/PROTOCOL.md).
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("shim") {
        return cotta_shim::main_with(&args[1..]);
    }
    match cli_main() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Error: {error:?}");
            std::process::ExitCode::FAILURE
        }
    }
}

fn cli_main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    if cli.version {
        println!("{}", cotta_daemon::server::version());
        return Ok(());
    }
    let Some(command) = cli.command else {
        use clap::CommandFactory;
        Cli::command().print_help()?;
        return Ok(());
    };
    if let Command::EnvProbe { a, b } = &command {
        env::print_probe(a, b);
        return Ok(());
    }
    let home = Home::from_env()?;
    // The user's environment, before any thread starts: the server reads it afresh (its tools and the cloud need the
    // user's PATH and proxy); commands that reach the cloud use the one saved last.
    let environment = match &command {
        Command::Start { foreground: true } => env::detect(&home, env::START_DETECT_TIMEOUT).or_else(|| env::read_detected(&home)),
        Command::Register { .. } => env::read_detected(&home),
        _ => None,
    };
    if let Some(environment) = &environment {
        // SAFETY: no other thread runs yet; the runtime starts below.
        unsafe { env::apply(environment) };
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    let code = runtime.block_on(run(home, command))?;
    std::process::exit(code)
}

async fn run(home: Home, command: Command) -> anyhow::Result<i32> {
    Ok(match command {
        Command::Start { foreground: true } => {
            if cotta_daemon::serve(home.clone(), default_port()).await? {
                0
            } else {
                eprintln!("{}", already_running(&home));
                1
            }
        }
        Command::Start { foreground: false } => control::start_background(&home).await?,
        Command::Stop => control::stop(&home).await,
        Command::Restart => match control::stop(&home).await {
            0 => control::start_background(&home).await?,
            _ => 1,
        },
        Command::Status { json: true } => {
            println!("{}", control::status_json(&home).await?);
            0
        }
        Command::Status { json: false } => control::status(&home).await,
        Command::Identity => {
            let identity = cotta_daemon::identity::MachineIdentity::load_or_create(&home)?;
            println!("Machine fingerprint: {}", identity.fingerprint);
            0
        }
        Command::Register { cloud, name, replace } => {
            let identity = cotta_daemon::identity::MachineIdentity::load_or_create(&home)?;
            let registration = cloud::Registration {
                home: &home,
                identity: &identity,
                cloud_url: cloud::cloud_url(cloud.as_deref()),
                name,
                replace,
            };
            cloud::register(registration, &mut cloud::Console).await?
        }
        Command::Connect { listen, port, remove } => match (listen, remove) {
            (Some(listen), _) => cli_direct::connect(&home, &listen, port).await?,
            (None, Some(remove)) => cli_direct::remove(&home, &remove).await?,
            (None, None) => {
                eprintln!("{}", cli_direct::CONNECT_HELP);
                1
            }
        },
        Command::Listen { action } if action == "off" => cli_direct::listen_off(&home)?,
        Command::Listen { .. } => cli_direct::listen_status(&home)?,
        Command::Env { action } => env::command(&home, &action),
        Command::Service { action } => control::service_command_line(&home, &action).await?,
        Command::Uninstall { yes } => control::uninstall(&home, yes).await?,
        Command::EnvProbe { .. } => 0,
    })
}

fn already_running(home: &Home) -> String {
    match control::read_pid(home) {
        Some(record) => {
            let at = record.url().map(|u| format!(" at {u}")).unwrap_or_default();
            format!("Cotta is already running{at} (pid {}).", record.pid)
        }
        None => "Cotta is already running.".into(),
    }
}
