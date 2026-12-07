use clap::{Parser, Subcommand};
use cotta_daemon::home::Home;

/// The Cotta daemon (Rust rewrite, in progress). `COTTA_HOME` moves its files away from `~/.cotta`.
#[derive(Parser)]
#[command(name = "cotta", version = cotta_daemon::server::version())]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve the Machine API in the foreground: on loopback, and on the interfaces added with `cotta connect`.
    Serve {
        /// The port while none is configured (`cotta connect --port` sets one).
        #[arg(long, default_value_t = cotta_daemon::DEFAULT_DIRECT_PORT)]
        port: u16,
    },
    /// Let the account's apps reach this machine directly at an address of it, or stop that.
    #[command(after_help = cotta_daemon::cli_direct::CONNECT_HELP)]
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
    /// Print this machine's key fingerprint, making the key on first use.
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
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let home = Home::from_env()?;
    match cli.command {
        Command::Serve { port } => cotta_daemon::serve(home, port).await,
        Command::Identity => {
            let identity = cotta_daemon::identity::MachineIdentity::load_or_create(&home)?;
            println!("Machine fingerprint: {}", identity.fingerprint);
            Ok(())
        }
        Command::Register { cloud, name, replace } => {
            let identity = cotta_daemon::identity::MachineIdentity::load_or_create(&home)?;
            let registration = cotta_daemon::cloud::Registration {
                home: &home,
                identity: &identity,
                cloud_url: cotta_daemon::cloud::cloud_url(cloud.as_deref()),
                name,
                replace,
            };
            let code = cotta_daemon::cloud::register(registration, &mut cotta_daemon::cloud::Console).await?;
            std::process::exit(code)
        }
        Command::Connect { listen, port, remove } => {
            use cotta_daemon::cli_direct;
            let code = match (listen, remove) {
                (Some(listen), _) => cli_direct::connect(&home, &listen, port).await?,
                (None, Some(remove)) => cli_direct::remove(&home, &remove).await?,
                (None, None) => {
                    eprintln!("{}", cli_direct::CONNECT_HELP);
                    1
                }
            };
            std::process::exit(code)
        }
        Command::Listen { action } => {
            let code = if action == "off" {
                cotta_daemon::cli_direct::listen_off(&home)?
            } else {
                cotta_daemon::cli_direct::listen_status(&home)?
            };
            std::process::exit(code)
        }
    }
}
