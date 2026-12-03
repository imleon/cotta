# cotta-runner protocol (version 1)

`cotta-runner` holds one child's pipes (Claude Code, started by the Cotta daemon) so the child outlives daemon
restarts. The daemon talks to it over a unix socket. The runner does not parse what flows through it: it numbers the
child's stdout lines, keeps them until they are acknowledged, and passes input through verbatim.

```
cotta-runner claude --socket <path> [--cwd <dir>] [--spool-dir <dir>] [--queue-memory-bytes N] [--orphan-timeout-secs N] -- <command> [args...]
```

- `claude` is the mode; `terminal` is reserved for a later version (a pty instead of pipes).
- The runner calls `setsid()` (its own session, so stopping the daemon's service leaves it running), creates the
  socket's directory with mode 0700 if missing, and binds the socket with mode 0600. A stale socket file (nothing
  listening) is replaced; a live one is an error.
- It starts `<command>` with the environment it was given, in `--cwd`, in its own process group, with piped
  stdin, stdout and stderr.
- Unacknowledged stdout lines stay in memory up to `--queue-memory-bytes` (default 8 MiB); beyond that the oldest
  move to `<spool-dir>/<socket name>.spool` (default: the socket's directory) and are read back in order on replay.
- `<socket>.log` holds timestamped lifecycle lines (start, connections, spills, exit), never the child's input or
  output. It is left in place when the runner exits.

## Framing

Newline-delimited lines in both directions, each a one-letter prefix and a space (except `E`). A raw line is
everything after the prefix (and, for `O`, the sequence number and its space), byte for byte, without its newline.
Child output that is not valid UTF-8 is passed through unchanged.

## Runner → client

| Line | When |
|---|---|
| `H <json>` | First line on every connection: `{"runner":"cotta-runner","protocol":1,"mode":"claude","version":"<runner version>","pid":<child pid>,"child_exited":null}`, or with `child_exited` set to the exit (as in `X`) once the child has exited. |
| `S <raw line>` | A line of the child's stderr. Not numbered or acknowledged; the last 64 KiB are replayed right after `H` on every connection, then new ones follow live. |
| `O <seq> <raw line>` | A line of the child's stdout, numbered from 1. |
| `X <json>` | The child exited: `{"code":0}` or `{"signal":"SIGTERM"}` (a number for unnamed signals). Always after the child's last `O`; repeated after the replay on every later connection. |

## Client → runner

| Line | Meaning |
|---|---|
| `R <seq>` | First line the client sends, after reading `H` (and any `S`): resume after `<seq>`. The runner sends every kept line numbered above it (0 = all of them), then `X` if the child has exited, then live lines. Without it the connection is closed. |
| `A <seq>` | Everything up to and including `<seq>` is safely handled; the runner drops it. |
| `I <raw line>` | Write the raw line and a newline to the child's stdin. |
| `E` | Close the child's stdin. |
| `K <signal>` | Send `TERM`, `INT` or `KILL` to the child's process group. |

Lines with any other prefix are ignored (and logged).

## Clients

One client at a time: a new connection that sends `R` replaces the current client, which is closed. A client that
cannot keep up with writes (10 s) is dropped; it reconnects and resumes from its last acknowledged line.

Ordering: replay and live forwarding happen under one lock, so a client sees every kept line above its resume point
exactly once and in order, and `X` after the child's last `O`.

## Lifecycle

- The runner exits once the child has exited, its `X` has reached a client and every line is acknowledged.
- With no client connected for `--orphan-timeout-secs` (default 21600, 6 hours): if the child has exited, the
  runner exits; if the child has also written nothing in that time, the runner sends it `TERM` (`KILL` after 5 s) and
  exits once it has gone.
- `SIGTERM` or `SIGINT` to the runner: `TERM` to the child (`KILL` after 5 s), then exit.
- On exit the runner removes its socket and spool file.

## Versions

`protocol` in `H` is raised when a change to this protocol needs a matching daemon. A daemon supports at least the
current and the previous protocol, and leaves alone runners whose protocol it does not know.
