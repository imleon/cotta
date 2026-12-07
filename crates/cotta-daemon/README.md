# Cotta daemon

The `cotta` daemon runs on each machine you use with the Cotta app. It drives Claude Code, reads your existing
Claude Code transcripts, and serves the Machine API to the apps of your Cotta account. One binary: the server, its
CLI, and the shim that holds Claude Code and the terminals (`crates/cotta-shim`). `install.sh` here installs a
release of it.

## Prerequisites

- **macOS (Apple Silicon) or Linux (x64, arm64).** The release is one self-contained binary.
- **Claude Code CLI, installed and logged in.** The daemon runs the `claude` on its service `PATH`; it never installs,
  downloads or upgrades the CLI. `install.sh` reads `PATH` and your environment from your login shell.

## Install

The Cotta app installs the daemon on this Mac, and on other machines over SSH or with the command it shows for a
direct connection. To install by hand:

```bash
curl -fsSL https://github.com/imleon/cotta/releases/download/v<version>/install.sh | sh -s -- --version <version>
```

It installs to `~/.cotta/versions/<version>` (keeping the previous version), links `~/.local/bin/cotta`, and runs the
daemon as your login service (LaunchAgent / systemd user unit). Then `cotta register` links the machine to your
account.

## Commands

```bash
cotta start            # start (through the service when installed; -f: in this terminal)
cotta status           # show status
cotta stop             # stop the server
cotta restart          # restart
cotta register         # link this machine to your Cotta account
cotta connect --listen <address>   # let your apps reach this machine directly at that address
cotta env detect       # read the environment tools run with from your login shell
cotta service install  # run as your login service
cotta uninstall        # stop, delete ~/.cotta and the cotta command
```

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `COTTA_HOME` | `~/.cotta` | Where the daemon keeps its files. Another home is for development: `service` and `uninstall` refuse it. |
| `COTTA_PORT` | `3443` | The port of direct connections until one is chosen. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Cotta reads Claude Code transcripts and session state. |

## License

Apache-2.0 — see [LICENSE](../../LICENSE).
