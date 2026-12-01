# Cotta

Web-first dashboard for your Claude Code projects and sessions. Cotta serves a web UI and an
API from a single local process, reading your existing Claude Code transcripts so you can browse,
continue, and manage sessions from the browser.

## Prerequisites

- **Node.js ≥ 22.13** — Cotta uses the built-in `node:sqlite` module, which runs without a flag starting in 22.13.0.
- **Claude Code CLI, installed and logged in** — Cotta drives sessions through the Claude Agent SDK
  using your machine's existing Claude Code credentials (`~/.claude`). Install and sign in to
  Claude Code first.
- **A GitHub account** — sign-in uses GitHub Device Flow and is restricted to a single GitHub user.

## Install

```bash
npm install -g ./cotta-<version>.tgz
```

No native build toolchain is required on common platforms — the terminal's pty dependency ships
prebuilt binaries.

## First run

Start the server in the background:

```bash
cotta start
```

Apps such as Cotta Desktop connect with their own keys and need nothing more. To also open this
server in a browser, set up Web sign-in once: it asks for the single GitHub username allowed to
sign in and stores it in the local database (not env).

```bash
cotta start --web-sign-in
```

Then open the URL it prints and sign in via the GitHub device flow. Run the same command again (after
`cotta stop`) or use **Settings → Change account** in the browser UI to change the allowed user.

## Commands

```bash
cotta start            # start in the background
cotta start -f         # run in the foreground
cotta status           # show status (exit 3 when not running)
cotta stop             # stop the server
cotta restart          # restart in the background
cotta uninstall        # stop, delete ~/.cotta, and run npm uninstall -g cotta (refuses while COTTA_DB_PATH is set)
```

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. Set `0.0.0.0` to expose Cotta to other machines. |
| `PORT` | `3000` | Listen port. |
| `COTTA_DB_PATH` | `~/.cotta/cotta.sqlite` | SQLite read-model path. The pidfile (`cotta.pid`), daemon log (`cotta.log`) and share assets live in the same directory. |
| `COTTA_COOKIE_SECURE` | unset | Set `true` when serving over HTTPS so the session cookie is marked Secure. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Cotta reads Claude Code transcripts and session state. |

Cotta creates the database and its directory on first start; no manual migration is needed.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
