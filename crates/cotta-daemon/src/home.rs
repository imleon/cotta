//! Where the daemon keeps its files. The installed daemon uses `~/.cotta`, as the TS daemon does, so the switchover
//! release finds the machine's identity, certificate and registration where they are. `COTTA_HOME` moves everything
//! elsewhere: development and tests never touch the maintainer's own `~/.cotta`.
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct Home {
    pub root: PathBuf,
}

impl Home {
    /// `COTTA_HOME`, or `~/.cotta`.
    pub fn from_env() -> anyhow::Result<Home> {
        if let Some(root) = std::env::var_os("COTTA_HOME").filter(|v| !v.is_empty()) {
            return Ok(Home { root: root.into() });
        }
        let home = std::env::var_os("HOME").ok_or_else(|| anyhow::anyhow!("HOME is not set"))?;
        Ok(Home {
            root: PathBuf::from(home).join(".cotta"),
        })
    }

    /// The machine key, the registration record and the direct listener's certificate: never inside a database, so
    /// copying one never copies the identity.
    pub fn identity_dir(&self) -> PathBuf {
        self.root.join("identity")
    }

    pub fn machine_key(&self) -> PathBuf {
        self.identity_dir().join("machine.key")
    }

    pub fn machine_record(&self) -> PathBuf {
        self.identity_dir().join("machine.json")
    }

    pub fn certificate_key(&self) -> PathBuf {
        self.identity_dir().join("direct-tls.key")
    }

    pub fn certificate(&self) -> PathBuf {
        self.identity_dir().join("direct-tls.crt")
    }

    /// Held (flock) by the running server: one server per home.
    pub fn lock_file(&self) -> PathBuf {
        self.root.join("cotta.lock")
    }

    /// The running server's pid and where it listens (`PidRecord`).
    pub fn pid_file(&self) -> PathBuf {
        self.root.join("cotta.pid")
    }

    pub fn log_file(&self) -> PathBuf {
        self.root.join("cotta.log")
    }

    /// The user's login-shell environment, as last detected (`cotta env detect`).
    pub fn environment_file(&self) -> PathBuf {
        self.root.join("environment.json")
    }

    /// Whether this is the installed daemon's home (`~/.cotta`, no `COTTA_HOME`): only that one owns the login service
    /// and the `cotta` command.
    pub fn is_default(&self) -> bool {
        std::env::var_os("COTTA_HOME").is_none_or(|v| v.is_empty())
    }
}

/// Creates a directory (and its parents) readable by this user only.
pub fn private_dir(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

/// Writes a file whole through a temporary beside it, so a reader never sees half of it; `mode` applies from the start.
pub fn write_atomic(path: &std::path::Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(&temporary, path)
}
