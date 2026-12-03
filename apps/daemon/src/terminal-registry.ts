import { randomUUID } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import * as pty from '@homebridge/node-pty-prebuilt-multiarch'
import type { WebSocket } from 'ws'
import { loginSessionEnvironment, userShell } from './environment.js'

const MAX_BUFFERED_BYTES = 1024 * 1024
const MAX_REPLAY_BYTES = 256 * 1024
/** A terminal no client is attached to is kept this long, then closed (stage 4 decision: as the old terminal). */
const DETACHED_TTL_MS = 30 * 60 * 1000
/** After SIGHUP, how long the shell's process group gets before SIGKILL (stage 4 decision E10). */
const HANGUP_GRACE_MS = 2000
const MAX_TERMINALS = 32
const DEFAULT_DIMENSIONS = { cols: 80, rows: 24 }

export type Pty = {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
}

export type PtyFactory = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }) => Pty

/** What a client sees of a terminal. */
export type TerminalInfo = { id: string; cwd: string; createdAtMs: number; attached: boolean }

type TerminalRecord = {
  id: string
  cwd: string
  createdAtMs: number
  pty: Pty
  socket: WebSocket | null
  cols: number
  rows: number
  replay: Buffer
  detachedTimer: ReturnType<typeof setTimeout> | null
  exited: boolean
}

export class TerminalError extends Error {
  constructor(
    readonly code: 'invalid_cwd' | 'too_many_terminals' | 'terminal_not_found',
    message: string,
  ) {
    super(message)
  }
}

export type TerminalAttachment = { write(data: string): void; resize(cols: number, rows: number): void; detach(): void }

/**
 * The machine's terminals (stage 4, step 6): each is a login shell in the directory it was created with, run as the
 * daemon's OS user without a sandbox (stage 1′ decision), and identified by an id the client keeps in its tab. A
 * terminal outlives its connection: a client that reconnects gets the recent output replayed. One client is attached
 * at a time; a new attachment takes the terminal over. Closing a terminal hangs up its shell like closing a Terminal.app
 * window: processes the user detached (`nohup`, `disown`) keep running.
 */
export class TerminalRegistry {
  private readonly terminals = new Map<string, TerminalRecord>()

  constructor(
    private readonly createPty: PtyFactory = (file, args, options) => pty.spawn(file, args, options),
    private readonly homeDirectory: () => string = homedir,
    private readonly signalGroup: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => process.kill(-pid, signal),
  ) {}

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
    // The user's login shell (launchd and systemd may not pass SHELL), started like a terminal app or an SSH login does:
    // from a fresh login's environment, nothing of the daemon's (its service's variables, COTTA_*).
    const shell = userShell()
    const cols = input.cols ?? DEFAULT_DIMENSIONS.cols
    const rows = input.rows ?? DEFAULT_DIMENSIONS.rows
    const created = this.createPty(shell, ['-l'], { cwd, env: { ...loginSessionEnvironment(), TERM: 'xterm-256color', COLORTERM: 'truecolor' }, cols, rows })
    const record: TerminalRecord = { id: randomUUID(), cwd, createdAtMs: Date.now(), pty: created, socket: null, cols, rows, replay: Buffer.alloc(0), detachedTimer: null, exited: false }
    this.terminals.set(record.id, record)
    this.startDetachedTimer(record)
    created.onData((data) => this.sendOutput(record, data))
    created.onExit(({ exitCode, signal }) => {
      record.exited = true
      if (this.terminals.get(record.id) !== record) return
      record.socket?.send(JSON.stringify({ type: 'exit', exitCode, signal }))
      record.socket?.close(1000, 'terminal exited')
      this.remove(record)
    })
    return info(record)
  }

  /** Attaches `socket` to a terminal, replaying its recent output; a previous attachment is closed. */
  attach(id: string, socket: WebSocket): TerminalAttachment {
    const record = this.terminals.get(id)
    if (!record) throw new TerminalError('terminal_not_found', 'This terminal has ended.')
    if (record.detachedTimer) clearTimeout(record.detachedTimer)
    record.detachedTimer = null
    const previous = record.socket
    record.socket = socket
    previous?.close(4000, 'terminal opened elsewhere')
    if (record.replay.byteLength > 0) socket.send(record.replay, { binary: true })
    const current = () => this.terminals.get(id) === record && record.socket === socket
    return {
      write: (data) => {
        if (current()) record.pty.write(data)
      },
      resize: (cols, rows) => {
        if (!current() || (record.cols === cols && record.rows === rows)) return
        record.cols = cols
        record.rows = rows
        record.pty.resize(cols, rows)
      },
      detach: () => {
        if (!current()) return
        record.socket = null
        this.startDetachedTimer(record)
      },
    }
  }

  /** Hangs up a terminal's shell; false when there is no such terminal. */
  close(id: string): boolean {
    const record = this.terminals.get(id)
    if (!record) return false
    record.socket?.close(1000, 'terminal closed')
    this.remove(record)
    this.hangUp(record)
    return true
  }

  /** Every terminal, as the daemon stops. */
  closeAll(): void {
    for (const record of [...this.terminals.values()]) {
      record.socket?.close(1001, 'server shutting down')
      this.remove(record)
      this.hangUp(record)
    }
  }

  private hangUp(record: TerminalRecord): void {
    if (record.exited) return
    try {
      record.pty.kill('SIGHUP')
    } catch {}
    const timer = setTimeout(() => {
      if (record.exited) return
      try {
        // The shell leads its own session and process group (the pty made it so); what is left in that group goes.
        this.signalGroup(record.pty.pid, 'SIGKILL')
      } catch {}
    }, HANGUP_GRACE_MS)
    timer.unref()
  }

  private startDetachedTimer(record: TerminalRecord): void {
    if (record.detachedTimer) clearTimeout(record.detachedTimer)
    record.detachedTimer = setTimeout(() => this.close(record.id), DETACHED_TTL_MS)
    record.detachedTimer.unref()
  }

  private remove(record: TerminalRecord): void {
    if (this.terminals.get(record.id) !== record) return
    if (record.detachedTimer) clearTimeout(record.detachedTimer)
    record.detachedTimer = null
    record.socket = null
    this.terminals.delete(record.id)
  }

  private sendOutput(record: TerminalRecord, data: string): void {
    if (this.terminals.get(record.id) !== record) return
    const bytes = Buffer.from(data)
    record.replay = Buffer.concat([record.replay, bytes]).subarray(Math.max(0, record.replay.byteLength + bytes.byteLength - MAX_REPLAY_BYTES))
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
