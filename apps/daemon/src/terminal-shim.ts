import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { inSystemdService, SHIM_PROTOCOL, SHIM_PROTOCOL_MIN, shimSocketDirectory } from './claude-cli/shim-child.js'

const CONNECT_TIMEOUT_MS = 10_000
const CONNECT_RETRY_MS = 25
/** A frame from the shim larger than this is a broken stream (the shim sends at most 64 KiB of output per frame). */
const MAX_FRAME_BYTES = 4 * 1024 * 1024

export type TerminalExit = { code?: number | null; signal?: string | number }

/** A connection to a terminal's shim: its output and exit, and what the user does to it. */
export interface TerminalConnection {
  onOutput(listener: (data: Buffer) => void): void
  /** The shell exited. */
  onExit(listener: (exit: TerminalExit) => void): void
  /**
   * The connection ended without an exit: the shim is gone, refused it, or let it go for a newer one. `gone`: nothing
   * listens on its socket (the shim was killed), so the socket file is only a leftover.
   */
  onLost(listener: (reason: string, gone: boolean) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  /** Ends the terminal: SIGHUP to its shell, SIGKILL to its group if it has not gone 2 s later (the shim does both). */
  hangUp(): void
  /** Lets go of the terminal, which keeps running. */
  disconnect(): void
}

export type TerminalLaunch = { shim: string; command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number; socketDirectory?: string }

/** Starts and reaches terminals held by cotta-shim; the registry's stand-in in tests. */
export interface TerminalBackend {
  /** Starts a shell in a new terminal held by a new shim, and connects to it. */
  start(launch: TerminalLaunch): { socketPath: string; connection: TerminalConnection }
  /** Connects to the shim of a terminal started earlier (by this daemon or a previous one). */
  connect(socketPath: string): TerminalConnection
}

export const shimTerminalBackend: TerminalBackend = {
  start(launch) {
    const directory = launch.socketDirectory ?? shimSocketDirectory()
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const socketPath = join(directory, `t-${randomBytes(6).toString('base64url')}.sock`)
    const errorPath = `${socketPath}.err`
    const shimArgs = ['terminal', '--socket', socketPath, '--cwd', launch.cwd, '--cols', String(launch.cols), '--rows', String(launch.rows), '--', launch.command, ...launch.args]
    // As for Claude Code: out of the daemon's service, so the terminal outlives the daemon and its restarts.
    const [file, args] = inSystemdService() ? ['systemd-run', ['--user', '--scope', '--quiet', launch.shim, ...shimArgs]] : [launch.shim, shimArgs]
    const errors = openSync(errorPath, 'w', 0o600)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { env: launch.env, stdio: ['ignore', 'ignore', errors], detached: true })
    } finally {
      closeSync(errors)
    }
    child.unref()
    const connection = new ShimTerminalConnection(socketPath)
    const failed = (reason: string) => connection.fail(reason)
    child.once('error', (error) => failed(`Unable to run cotta-shim: ${error.message}`))
    child.once('exit', (code, signal) => {
      let reason = ''
      try {
        reason = readFileSync(errorPath, 'utf8').trim().slice(-2_000)
      } catch {}
      rmSync(errorPath, { force: true })
      // Exiting before it greeted means it did not start; afterwards the connection reports the exit.
      if (!connection.greeted) failed(`cotta-shim exited before it accepted a connection (${signal ?? code})${reason ? `: ${reason}` : '.'}`)
    })
    connection.once('greeted', () => rmSync(errorPath, { force: true }))
    return { socketPath, connection }
  },
  connect: (socketPath) => new ShimTerminalConnection(socketPath),
}

type Listeners = { output: Array<(data: Buffer) => void>; exit: Array<(exit: TerminalExit) => void>; lost: Array<(reason: string, gone: boolean) => void>; greeted: Array<() => void> }

/** One connection to a terminal's shim (apps/shim/PROTOCOL.md, "Terminal mode"). */
class ShimTerminalConnection implements TerminalConnection {
  greeted = false
  private socket: Socket | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private outgoing: Buffer[] = []
  private ended = false
  private readonly listeners: Listeners = { output: [], exit: [], lost: [], greeted: [] }

  constructor(readonly socketPath: string) {
    this.connect(Date.now())
  }

  onOutput(listener: (data: Buffer) => void): void {
    this.listeners.output.push(listener)
  }
  onExit(listener: (exit: TerminalExit) => void): void {
    this.listeners.exit.push(listener)
  }
  onLost(listener: (reason: string, gone: boolean) => void): void {
    this.listeners.lost.push(listener)
  }
  once(_event: 'greeted', listener: () => void): void {
    this.listeners.greeted.push(listener)
  }

  write(data: string): void {
    this.send('I', Buffer.from(data))
  }

  resize(cols: number, rows: number): void {
    const payload = Buffer.alloc(4)
    payload.writeUInt16BE(cols, 0)
    payload.writeUInt16BE(rows, 2)
    this.send('W', payload)
  }

  hangUp(): void {
    this.send('C', Buffer.alloc(0))
    // Once the frame is out: the shim carries on with the hang-up on its own.
    this.ended = true
    if (this.socket && this.greeted) this.socket.end()
  }

  disconnect(): void {
    this.ended = true
    this.socket?.destroy()
  }

  fail(reason: string, gone = false): void {
    if (this.ended) return
    this.ended = true
    this.socket?.destroy()
    for (const listener of this.listeners.lost) listener(reason, gone)
  }

  private send(kind: string, payload: Buffer): void {
    if (this.ended) return
    const frame = Buffer.alloc(5 + payload.byteLength)
    frame.write(kind, 0, 'latin1')
    frame.writeUInt32BE(payload.byteLength, 1)
    payload.copy(frame, 5)
    if (this.socket && this.greeted) this.socket.write(frame)
    else this.outgoing.push(frame)
  }

  private connect(startedAt: number): void {
    if (this.ended) return
    const socket = connect(this.socketPath)
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy()
      if (this.socket === socket) return this.fail(error.message)
      // A shim just started may not listen yet; one started earlier either answers or is gone.
      if ((error.code === 'ENOENT' || error.code === 'ECONNREFUSED') && Date.now() - startedAt < CONNECT_TIMEOUT_MS) {
        setTimeout(() => this.connect(startedAt), CONNECT_RETRY_MS)
        return
      }
      this.fail(`Unable to reach cotta-shim at ${this.socketPath}: ${error.message}`, error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
    })
    socket.once('connect', () => {
      if (this.ended && this.outgoing.length === 0) {
        socket.destroy()
        return
      }
      this.socket = socket
      socket.on('data', (chunk: Buffer) => this.receive(chunk))
      socket.once('close', () => {
        if (!this.ended) this.fail('the connection closed')
      })
    })
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.byteLength ? Buffer.concat([this.buffer, chunk]) : chunk
    if (!this.greeted) {
      const newline = this.buffer.indexOf(10)
      if (newline === -1) return
      const line = this.buffer.subarray(0, newline).toString('utf8')
      this.buffer = this.buffer.subarray(newline + 1)
      if (!this.hello(line)) return
    }
    while (this.buffer.byteLength >= 5) {
      const length = this.buffer.readUInt32BE(1)
      if (length > MAX_FRAME_BYTES) {
        this.fail('a frame from cotta-shim exceeds the size limit')
        return
      }
      if (this.buffer.byteLength < 5 + length) return
      const kind = String.fromCharCode(this.buffer[0] as number)
      const payload = this.buffer.subarray(5, 5 + length)
      this.buffer = this.buffer.subarray(5 + length)
      if (kind === 'O') {
        if (!this.ended) for (const listener of this.listeners.output) listener(Buffer.from(payload))
      } else if (kind === 'X') {
        let exit: TerminalExit = {}
        try {
          exit = JSON.parse(payload.toString('utf8')) as TerminalExit
        } catch {}
        const wasEnded = this.ended
        this.ended = true
        this.socket?.end()
        if (!wasEnded) for (const listener of this.listeners.exit) listener(exit)
        return
      } else {
        this.fail(`unexpected frame ${JSON.stringify(kind)} from cotta-shim`)
        return
      }
    }
  }

  /** Checks the greeting; false (and the connection failed) when this is not a terminal shim this daemon speaks to. */
  private hello(line: string): boolean {
    let hello: { shim?: unknown; protocol?: unknown; mode?: unknown }
    try {
      hello = JSON.parse(line.startsWith('H ') ? line.slice(2) : '') as typeof hello
    } catch {
      this.fail('cotta-shim sent no greeting')
      return false
    }
    if (hello.shim !== 'cotta-shim' || hello.mode !== 'terminal') {
      this.fail(`What listens at ${this.socketPath} is not a terminal cotta-shim; leaving it alone.`)
      return false
    }
    // Terminal mode came with protocol 2.
    if (typeof hello.protocol !== 'number' || hello.protocol < Math.max(2, SHIM_PROTOCOL_MIN) || hello.protocol > SHIM_PROTOCOL) {
      this.fail(`cotta-shim at ${this.socketPath} speaks protocol ${String(hello.protocol)}, which this daemon does not; leaving it alone.`)
      return false
    }
    this.greeted = true
    for (const listener of this.listeners.greeted) listener()
    for (const frame of this.outgoing.splice(0)) this.socket?.write(frame)
    if (this.ended) this.socket?.end()
    return true
  }
}
