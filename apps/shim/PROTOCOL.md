# cotta-shim protocol (version 2)

`cotta-shim` holds one child for the Cotta daemon so the child outlives daemon restarts: Claude Code's pipes
(Claude mode), or a shell in a terminal (terminal mode, below). The daemon talks to it over a unix socket. The shim does not parse what flows through it: it numbers the
child's stdout lines, keeps them until they are acknowledged, and passes input through verbatim.

```
cotta-shim --version
cotta-shim terminal --socket <path> [--cwd <dir>] [--cols N] [--rows N] [--replay-bytes N] -- <command> [args...]
cotta-shim claude --socket <path> [--cwd <dir>] [--spool-dir <dir>] [--queue-memory-bytes N] [--orphan-timeout-secs N] -- <command> [args...]
```

- `--version` prints `cotta-shim <version> protocol <n>` and exits; `<version>` is the build (see Versions).
- `claude` and `terminal` are the modes. Everything up to "Terminal mode" is Claude mode.
- The shim calls `setsid()` (its own session, so stopping the daemon's service leaves it running), creates the
  socket's directory with mode 0700 if missing, and binds the socket with mode 0600. A stale socket file (nothing
  listening) is replaced; a live one is an error.
- It starts `<command>` with the environment it was given, in `--cwd`, in its own process group, with piped
  stdin, stdout and stderr.
- Unacknowledged stdout lines stay in memory up to `--queue-memory-bytes` (default 8 MiB); beyond that the oldest
  move to `<spool-dir>/<socket name>.spool` (default: the socket's directory) and are read back in order on replay.
- `<socket>.log` holds timestamped lifecycle lines (start, connections, spills, exit), never the child's input or
  output. It is left in place when the shim exits.

## Framing

Newline-delimited lines in both directions, each a one-letter prefix and a space (except `E`). A raw line is
everything after the prefix (and, for `O`, the sequence number and its space), byte for byte, without its newline.
Child output that is not valid UTF-8 is passed through unchanged.

## Shim → client

| Line | When |
|---|---|
| `H <json>` | First line on every connection: `{"shim":"cotta-shim","protocol":2,"mode":"claude","version":"<build>","pid":<child pid>,"child_exited":null}`, or with `child_exited` set to the exit (as in `X`) once the child has exited. |
| `S <raw line>` | A line of the child's stderr. Not numbered or acknowledged; the last 64 KiB are replayed right after `H` on every connection, then new ones follow live. |
| `O <seq> <raw line>` | A line of the child's stdout, numbered from 1. |
| `X <json>` | The child exited: `{"code":0}` or `{"signal":"SIGTERM"}` (a number for unnamed signals). Always after the child's last `O`; repeated after the replay on every later connection. |

## Client → shim

| Line | Meaning |
|---|---|
| `R <seq>` | First line the client sends, after reading `H` (and any `S`): resume after `<seq>`. The shim sends every kept line numbered above it (0 = all of them), then `X` if the child has exited, then live lines. Without it the connection is closed. |
| `A <seq>` | Everything up to and including `<seq>` is safely handled; the shim drops it. |
| `I <raw line>` | Write the raw line and a newline to the child's stdin. |
| `E` | Close the child's stdin. |
| `K <signal>` | Send `TERM`, `INT` or `KILL` to the child's process group. |

Lines with any other prefix are ignored (and logged).

## Clients

One client at a time: a new connection that sends `R` replaces the current client, which is closed. A write the
client does not take within 10 s drops it; how much output is waiting for it never does (it waits in the queue). A
client that comes back resumes from its last acknowledged line.

Ordering: each client has one writer that sends from the queue by sequence number, so replay and live lines are one
stream: a client sees every kept line above its resume point exactly once and in order, and `X` after the child's
last `O`. `S` lines are not numbered and may interleave with `O` lines anywhere.

## Lifecycle

- The shim exits once the child has exited, its `X` has reached a client and every line is acknowledged.
- With no client connected for `--orphan-timeout-secs` (default 21600, 6 hours): if the child has exited, the
  shim exits; if the child has also written nothing in that time, the shim sends it `TERM` (`KILL` after 5 s) and
  exits once it has gone.
- `SIGTERM` or `SIGINT` to the shim: `TERM` to the child (`KILL` after 5 s), then exit.
- On exit the shim removes its socket and spool file.

## Terminal mode

`cotta-shim terminal` starts `<command>` (the user's login shell) in a new pty of `--cols` × `--rows` (default
80 × 24), in its own session with the pty as its controlling terminal, in `--cwd`, with the environment it was
given. Setup, the socket, its log and `setsid()` are as in Claude mode.

The shim always reads the terminal, whether or not a client is connected, and keeps the most recent
`--replay-bytes` of output (default 256 KiB). Nothing is numbered or acknowledged: a terminal needs the recent
screen, not every byte.

On every connection the shim sends `H` as a line, as in Claude mode, with `"mode":"terminal"`, the shell's `pid`,
`child_exited`, and the current `cols` and `rows`. After it, both directions are binary frames: a kind byte, the
payload's length as 4 bytes big-endian, then the payload.

| Shim → client | |
|---|---|
| `O` | Terminal output. First everything the ring holds, then live output. A client that falls behind the ring skips to its oldest byte. |
| `X` | The shell exited: the same JSON as `X` in Claude mode, after the last `O`. |

| Client → shim | |
|---|---|
| `I` | Input, written to the terminal as is. |
| `W` | Resize: columns, then rows, each 2 bytes big-endian (the shell's foreground group gets `SIGWINCH`). |
| `C` | Close: `SIGHUP` to the shell, as closing a terminal window does (processes it detached keep running); its process group gets `SIGKILL` if the shell has not exited 2 s later. |

Any other frame, or one over 1 MiB, drops the client. One client at a time, as in Claude mode (no `R`: the new
client gets the ring). A write the client does not take within 10 s drops it.

The shim exits once the shell has exited and its `X` has reached the client, or at once when no client is connected
then. There is no orphan timeout: a terminal runs until it is closed or its shell exits. `SIGTERM` or `SIGINT` to
the shim hangs the shell up as `C` does.

## Versions

History: 1, Claude mode; 2, adds terminal mode (Claude mode unchanged).

Two numbers, in `H` and in `--version`:

- `protocol`: this document's version. A daemon speaks the current protocol and the previous one (shims a previous
  daemon left running), and leaves alone a shim whose protocol it does not speak, or that is not a `cotta-shim`:
  it sends it nothing and does not take it over.
- `version`: the build, `<package version>+<hash of the shim's sources>` (build.rs), so every change to the shim's
  code gives a new one without a manual bump. A daemon retires a shim it took over whose protocol is older than
  the current one, or whose build is not the one it would start now (`--version` of its own `bin/cotta-shim`): it
  closes that Claude Code once it is idle (no turn, no permission request, no background task), and the session's
  next turn resumes under the current shim. Nothing it was doing is cut short.

### Changing the protocol

Any change a daemon must know about (a line, a field, a meaning, an order) raises `protocol`:

1. Raise `PROTOCOL` in `src/main.rs` and `SHIM_PROTOCOL` in `apps/daemon/src/claude-cli/shim-child.ts` together (a
   daemon test checks they agree), and the version in this document's title.
2. Set `SHIM_PROTOCOL_MIN` to the previous protocol, and keep the daemon speaking it: shims started by the last
   release are still running when the new daemon starts. Drop it one release later; by then every such shim has
   been retired.
3. Describe the change here.
