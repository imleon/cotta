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
    /// Serve the Machine API in the foreground, on loopback only for now.
    Serve {
        #[arg(long, default_value_t = cotta_daemon::DEFAULT_DIRECT_PORT)]
        port: u16,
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
    }
}
