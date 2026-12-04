import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { WebSocket } from 'ws'
import { resolveShimExecutable, shimSocketDirectory } from './claude-cli/shim-child.js'
import { loginSessionEnvironment, userShell } from './environment.js'
import { shimTerminalBackend, type TerminalBackend, type TerminalConnection, type TerminalExit } from './terminal-shim.js'
import { MemoryTerminalStore, type TerminalStore } from './terminal-store.js'

const MAX_BUFFERED_BYTES = 1024 * 1024
const MAX_TERMINALS = 32
const DEFAULT_DIMENSIONS = { cols: 80, rows: 24 }
/** A terminal shim's socket (`t-` and 8 random characters); a Claude Code shim's is 8 random characters alone. */
const TERMINAL_SOCKET = /^t-[A-Za-z0-9_-]{8}\.sock$/

/** What a terminal's shim directory keeps of it beside its socket, so it is found again without the database. */
type TerminalNote = { id: string; cwd: string; createdAtMs: number }

/** What a client sees of a terminal. */
export type TerminalInfo = { id: string; cwd: string; createdAtMs: number; attached: boolean }

type TerminalRecord = {
  id: string
  cwd: string
  createdAtMs: number
  socketPath: string
  /** The daemon's connection to the terminal's shim: kept while nobody is attached too, so an exit is noticed. */
  connection: TerminalConnection
  socket: WebSocket | null
}

export class TerminalError extends Error {
  constructor(
    readonly code: 'invalid_cwd' | 'too_many_terminals' | 'terminal_not_found' | 'terminal_unavailable',
    message: string,
  ) {
    super(message)
  }
}

export type TerminalAttachment = { write(data: string): void; resize(cols: number, rows: number): void; detach(): void }

export type TerminalRegistryOptions = {
  backend?: TerminalBackend
  store?: TerminalStore
  homeDirectory?: () => string
  shimExecutable?: () => string | null
  /** The shell to start (default: the user's login shell). */
  shell?: () => string
  /** Where the shims' sockets go, and where `recover` looks for terminals the database lost (default: shimSocketDirectory()). */
  socketDirectory?: string
}

/**
 * The machine's terminals: each is the user's login shell in the directory it was created with, run as the daemon's
 * OS user without a sandbox, and held by its own cotta-shim (terminal mode), so the shell and what runs in it outlive
 * the daemon. A terminal runs until it is closed or its shell exits, attached or not; a later daemon takes it over
 * (`recover`). A client that attaches gets the shim's recent output replayed; one client at a time, a new attachment
 * takes the terminal over. Closing hangs the shell up like closing a Terminal.app window: processes the user
 * detached (`nohup`, `disown`) keep running.
 */
export class TerminalRegistry {
  private readonly terminals = new Map<string, TerminalRecord>()
  private readonly backend: TerminalBackend
  private readonly store: TerminalStore
  private readonly homeDirectory: () => string
  private readonly shimExecutable: () => string | null
  private readonly shell: () => string
  private readonly socketDirectory: string | undefined

  constructor(options: TerminalRegistryOptions = {}) {
    this.backend = options.backend ?? shimTerminalBackend
    this.store = options.store ?? new MemoryTerminalStore()
    this.homeDirectory = options.homeDirectory ?? homedir
    this.shimExecutable = options.shimExecutable ?? (() => resolveShimExecutable())
    this.shell = options.shell ?? userShell
    this.socketDirectory = options.socketDirectory
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map(info)
  }

  get(id: string): TerminalInfo | null {
    const record = this.terminals.get(id)
    return record ? info(record) : null
  }

  /** Starts a shell in `cwd` (the home directory when absent), which must be an existing directory the user can enter. */
  create(input: { cwd?: string | null; cols?: number; rows?: number } = {}): TerminalInfo {
    if (this.terminals.size >= MAX_TERMINALS) throw new TerminalError('too_many_terminals', `At most ${MAX_TERMINALS} terminals can be open on a machine.`)
    if (input.cwd && !isAbsolute(input.cwd)) throw new TerminalError('invalid_cwd', 'The directory must be an absolute path.')
    const cwd = input.cwd ? resolve(input.cwd) : this.homeDirectory()
    try {
      if (!statSync(cwd).isDirectory()) throw new Error()
      accessSync(cwd, constants.R_OK | constants.X_OK)
    } catch {
      throw new TerminalError('invalid_cwd', `${cwd} is not a directory this user can open.`)
    }
    const shim = this.shimExecutable()
    if (!shim) throw new TerminalError('terminal_unavailable', 'cotta-shim was not found (bin/cotta-shim next to the daemon, or COTTA_SHIM_PATH).')
    // The user's login shell (launchd and systemd may not pass SHELL), started like a terminal app or an SSH login does:
    // from a fresh login's environment, nothing of the daemon's (its service's variables, COTTA_*).
    const { socketPath, connection } = this.backend.start({
      shim,
      command: this.shell(),
      args: ['-l'],
      cwd,
      env: { ...loginSessionEnvironment(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      cols: input.cols ?? DEFAULT_DIMENSIONS.cols,
      rows: input.rows ?? DEFAULT_DIMENSIONS.rows,
      ...(this.socketDirectory ? { socketDirectory: this.socketDirectory } : {}),
    })
    const record: TerminalRecord = { id: randomUUID(), cwd, createdAtMs: Date.now(), socketPath, connection, socket: null }
    this.track(record, connection)
    this.terminals.set(record.id, record)
    this.store.save({ id: record.id, cwd, socketPath, createdAtMs: record.createdAtMs })
    try {
      writeFileSync(`${socketPath}.json`, `${JSON.stringify({ id: record.id, cwd, createdAtMs: record.createdAtMs } satisfies TerminalNote)}\n`, { mode: 0o600 })
    } catch {}
    return info(record)
  }

  /**
   * Takes over the terminals a previous daemon left (their shims keep them running): those in the database, and any
   * other terminal shim in the socket directory (the database was reset or restored), so none runs on unseen. One
   * whose shim is gone is forgotten. Returns how many it took over.
   */
  recover(): number {
    let recovered = 0
    const known = new Set<string>()
    for (const row of this.store.list()) {
      known.add(row.socketPath)
      if (this.terminals.has(row.id)) continue
      if (!existsSync(row.socketPath)) {
        this.store.delete(row.id)
        continue
      }
      this.adopt(row)
      recovered++
    }
    for (const socketPath of this.unknownSockets(known)) {
      const note = readNote(`${socketPath}.json`)
      const id = note?.id && !this.terminals.has(note.id) ? note.id : randomUUID()
      // Without its note (lost with the files), the terminal still shows, under the home directory.
      const row = { id, cwd: note?.cwd ?? this.homeDirectory(), createdAtMs: note?.createdAtMs ?? modifiedAtMs(socketPath), socketPath }
      this.store.save(row)
      this.adopt(row)
      recovered++
    }
    return recovered
  }

  private adopt(row: { id: string; cwd: string; createdAtMs: number; socketPath: string }): void {
    const record: TerminalRecord = { ...row, connection: this.backend.connect(row.socketPath), socket: null }
    this.track(record, record.connection)
    this.terminals.set(record.id, record)
  }

  private unknownSockets(known: Set<string>): string[] {
    const directory = this.socketDirectory ?? shimSocketDirectory()
    try {
      return readdirSync(directory)
        .filter((name) => TERMINAL_SOCKET.test(name))
        .map((name) => join(directory, name))
        .filter((path) => !known.has(path))
    } catch {
      return []
    }
  }

  /** Attaches `socket` to a terminal, replaying its recent output; a previous attachment is closed. */
  attach(id: string, socket: WebSocket): TerminalAttachment {
    const record = this.terminals.get(id)
    if (!record) throw new TerminalError('terminal_not_found', 'This terminal has ended.')
    const previous = record.socket
    record.socket = socket
    previous?.close(4000, 'terminal opened elsewhere')
    // A new connection gets the shim's recent output first; the shim lets the previous one go.
    const connection = this.backend.connect(record.socketPath)
    const replaced = record.connection
    record.connection = connection
    this.track(record, connection)
    replaced.disconnect()
    const current = () => this.terminals.get(id) === record && record.socket === socket
    return {
      write: (data) => {
        if (current()) record.connection.write(data)
      },
      resize: (cols, rows) => {
        if (current()) record.connection.resize(cols, rows)
      },
      detach: () => {
        if (current()) record.socket = null
      },
    }
  }

  /** Hangs up a terminal's shell; false when there is no such terminal. */
  close(id: string): boolean {
    const record = this.terminals.get(id)
    if (!record) return false
    record.socket?.close(1000, 'terminal closed')
    this.remove(record)
    record.connection.hangUp()
    return true
  }

  /** Lets go of every terminal as the daemon stops: they keep running, and the next daemon takes them over. */
  detachAll(): void {
    for (const record of [...this.terminals.values()]) {
      record.socket?.close(1001, 'server shutting down')
      record.socket = null
      record.connection.disconnect()
      this.terminals.delete(record.id)
    }
  }

  /** Wires a connection's output and end to its terminal, for as long as it is the terminal's connection. */
  private track(record: TerminalRecord, connection: TerminalConnection): void {
    const live = () => this.terminals.get(record.id) === record && record.connection === connection
    connection.onOutput((data) => {
      if (live()) this.sendOutput(record, data)
    })
    connection.onExit((exit) => {
      if (!live()) return
      this.ended(record, exit)
    })
    connection.onLost((reason, gone) => {
      if (!live()) return
      // The shim is gone without an exit (killed, or it never started): the terminal is over all the same.
      console.error(`terminal ${record.id}: ${reason}`)
      // A socket nobody listens on is a killed shim's leftover; it would otherwise be taken over again at each start.
      if (gone) rmSync(record.socketPath, { force: true })
      this.ended(record, {})
    })
  }

  private ended(record: TerminalRecord, exit: TerminalExit): void {
    const socket = record.socket
    this.remove(record)
    socket?.send(JSON.stringify({ type: 'exit', exitCode: exit.code ?? null, signal: exit.signal ?? null }))
    socket?.close(1000, 'terminal exited')
    // The shim writes its last lines as it exits; its log goes after (or at the next start, as a stale one).
    setTimeout(() => rmSync(`${record.socketPath}.log`, { force: true }), 1_000).unref()
  }

  private remove(record: TerminalRecord): void {
    if (this.terminals.get(record.id) !== record) return
    record.socket = null
    this.terminals.delete(record.id)
    this.store.delete(record.id)
    // Closed or ended: nothing is to find it again.
    rmSync(`${record.socketPath}.json`, { force: true })
  }

  private sendOutput(record: TerminalRecord, bytes: Buffer): void {
    const socket = record.socket
    if (!socket) return
    if (socket.bufferedAmount + bytes.byteLength > MAX_BUFFERED_BYTES) {
      // The client cannot keep up: it reconnects and gets the replay.
      socket.close(1013, 'terminal output buffer exceeded')
      return
    }
    socket.send(bytes, { binary: true })
  }
}

function info(record: TerminalRecord): TerminalInfo {
  return { id: record.id, cwd: record.cwd, createdAtMs: record.createdAtMs, attached: record.socket !== null }
}

function readNote(path: string): TerminalNote | null {
  try {
    const note = JSON.parse(readFileSync(path, 'utf8')) as Partial<TerminalNote>
    return typeof note.id === 'string' && typeof note.cwd === 'string' && typeof note.createdAtMs === 'number' ? (note as TerminalNote) : null
  } catch {
    return null
  }
}

function modifiedAtMs(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Date.now()
  }
}
