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
    }
}
