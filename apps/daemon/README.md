# Cotta daemon

The `cotta` daemon runs on each machine you use with the Cotta app. It drives Claude Code, indexes your existing
Claude Code transcripts, and serves an API to trusted clients (the Cotta app, which signs in with its own key).

## Prerequisites

- **macOS or Linux.** The release tarball bundles its own Node runtime.
- **Claude Code CLI, installed and logged in.** The daemon runs the `claude` on its service `PATH`; it never installs,
  downloads or upgrades the CLI. `install.sh` reads `PATH` and your environment from your login shell.

## Install

The Cotta app installs the daemon on this Mac, and on other machines over SSH or with the command it shows for a
direct connection. To install by hand:

```bash
curl -fsSL https://github.com/imleon/cotta/releases/download/v<version>/install.sh | sh -s -- --version <version>
```

It installs to `~/.cotta/versions/<version>` (keeping the previous version), links `~/.local/bin/cotta`, and runs the
daemon as your login service (LaunchAgent / systemd user unit).

## Commands

```bash
cotta start            # start in the background
cotta start -f         # run in the foreground
cotta status           # show status (exit 3 when not running)
cotta stop             # stop the server
cotta restart          # restart in the background
cotta service install  # run as your login service
cotta clients list     # clients trusted to use this machine (approve / revoke)
cotta uninstall        # stop, delete ~/.cotta and the cotta command (refuses while COTTA_DB_PATH is set)
```

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address of the local listener. |
| `PORT` | last port used, from `3000` | Listen port. |
| `COTTA_DB_PATH` | `~/.cotta/cotta.sqlite` | SQLite path. The pidfile (`cotta.pid`), log (`cotta.log`) and saved environment live in the same directory. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Cotta reads Claude Code transcripts and session state. |

The daemon creates the database and its directory on first start; no manual migration is needed.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
