import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { databasePath } from '../cotta-home.js'

/** What CliTransport needs from Claude Code's process: a ChildProcess, or Claude Code held by cotta-runner. */
export interface ClaudeChild extends EventEmitter {
  readonly pid?: number | undefined
  readonly stdin: Writable
  readonly stdout: NodeJS.ReadableStream
  readonly stderr: NodeJS.ReadableStream
  kill(signal?: NodeJS.Signals): boolean
  /** With a runner: stdout arrives as `line` events (raw line, sequence number) and is acknowledged up to `seq`. */
  acknowledge?(seq: number): void
}

const RUNNER_PROTOCOL = 1
const CONNECT_TIMEOUT_MS = 10_000
const CONNECT_RETRY_MS = 25
// macOS limits a unix socket path to 104 bytes (Linux 108).
const MAX_SOCKET_PATH = 100

/**
 * The cotta-runner binary: COTTA_RUNNER_PATH, the installed tarball's bin/cotta-runner, or a cargo build in this
 * checkout. Null when there is none, and the daemon starts Claude Code directly.
 */
export function resolveRunnerExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.COTTA_RUNNER_PATH, env.COTTA_INSTALL_ROOT ? join(env.COTTA_INSTALL_ROOT, 'bin/cotta-runner') : undefined]
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../../runner/target')
  candidates.push(join(checkout, 'release/cotta-runner'), join(checkout, 'debug/cotta-runner'))
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate
  return null
}

/** Where runner sockets live: `runners/` next to the database, or a per-user temp directory when that path is too long. */
export function runnerSocketDirectory(): string {
  // Absolute: the runner binds the path from its own working directory.
  const preferred = join(dirname(resolve(databasePath())), 'runners')
  if (preferred.length + 18 <= MAX_SOCKET_PATH) return preferred
  return join('/tmp', `cotta-runners-${process.getuid?.() ?? 'user'}`)
}

/**
 * The runner directory holds sockets to Claude Code and its spooled output: it must be this user's own and closed to
 * others. A directory another user made first (the /tmp fallback is a predictable path) is refused, not used.
 */
function assertPrivateDirectory(directory: string): void {
  const info = lstatSync(directory)
  const uid = process.getuid?.()
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0)
    throw new Error(`Refusing to use ${directory} for cotta-runner: it must be a directory owned by this user with mode 0700.`)
}

/** Removes the logs of runners that are gone (their socket is): one killed, or one this daemon exited too soon to clean up after. */
export function removeStaleRunnerLogs(directory = runnerSocketDirectory()): void {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return
  }
  for (const name of names) {
    const socket = name.replace(/\.(log|err)$/, '')
    if (socket !== name && socket.endsWith('.sock') && !names.includes(socket)) rmSync(join(directory, name), { force: true })
  }
}

type RunnerExit = { code?: number; signal?: string | number }

let systemdScope: boolean | undefined
/**
 * Under a systemd service, restarting the unit stops every process in its control group; the runner moves to a scope
 * of its own (as the updater does) so it outlives the daemon.
 */
function inSystemdService(): boolean {
  if (process.platform !== 'linux' || !process.env.INVOCATION_ID) return false
  systemdScope ??= spawnSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { stdio: 'ignore', timeout: 5_000 }).status === 0
  return systemdScope
}

export type RunnerLaunch = { runner: string; command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; socketDirectory?: string }

/**
 * Claude Code started by cotta-runner and reached over its socket (apps/runner/PROTOCOL.md), presented as a child
 * process: stdout carries the runner's numbered lines (acknowledged once handed on), stdin becomes `I` lines.
 */
export class RunnerChild extends EventEmitter implements ClaudeChild {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly socketPath: string
  private childPid: number | undefined
  /** The runner process this child started (not when taking one over): signalled directly before it has answered. */
  private runnerPid: number | undefined
  private socket: Socket | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private outgoing: string[] = []
  private lastSeq = 0
  private ackedSeq = 0
  private exit: RunnerExit | null = null
  private finished = false
  private detached = false

  /** Starts Claude Code under a new runner, or (with a socket path) takes over a runner a previous daemon started. */
  constructor(target: RunnerLaunch | { attach: string }) {
    super()
    if ('attach' in target) this.socketPath = target.attach
    else {
      const directory = target.socketDirectory ?? runnerSocketDirectory()
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      assertPrivateDirectory(directory)
      this.socketPath = join(directory, `${randomBytes(6).toString('base64url')}.sock`)
    }
    let pending = ''
    this.stdin = new Writable({
      write: (chunk: Buffer | string, _encoding, callback) => {
        pending += chunk.toString()
        let newline = pending.indexOf('\n')
        while (newline !== -1) {
          this.send(`I ${pending.slice(0, newline)}`)
          pending = pending.slice(newline + 1)
          newline = pending.indexOf('\n')
        }
        this.flushed(callback)
      },
      final: (callback) => {
        if (pending) this.send(`I ${pending}`)
        pending = ''
        this.send('E')
        this.flushed(callback)
      },
    })
    if ('attach' in target) {
      this.connect(Date.now(), false)
      return
    }
    const runnerArgs = ['claude', '--socket', this.socketPath, ...(target.cwd ? ['--cwd', target.cwd] : []), '--', target.command, ...target.args]
    // The runner calls setsid() itself; detached and no shared stdio so it outlives this process.
    const [file, args] = inSystemdService() ? ['systemd-run', ['--user', '--scope', '--quiet', target.runner, ...runnerArgs]] : [target.runner, runnerArgs]
    // The runner reports a failure to start on stderr; kept in a file beside the socket until it answers.
    const errors = openSync(this.errorPath, 'w', 0o600)
    let process_: ReturnType<typeof spawn>
    try {
      process_ = spawn(file, args, { env: target.env, stdio: ['ignore', 'ignore', errors], detached: true })
    } finally {
      closeSync(errors)
    }
    process_.unref()
    this.runnerPid = process_.pid
    process_.once('error', (error) => this.fail(`Unable to run cotta-runner: ${error.message}`))
    process_.once('exit', (code, signal) => {
      // The runner exits on its own only after the client has acknowledged everything; earlier means it failed to start.
      if (this.socket || this.finished) return
      let reason = ''
      try {
        reason = readFileSync(this.errorPath, 'utf8').trim().slice(-2_000)
      } catch {}
      this.fail(`cotta-runner exited before it accepted a connection (${signal ?? code})${reason ? `: ${reason}` : '.'}`)
    })
    this.connect(Date.now(), true)
  }

  /**
   * Lets go of the runner without stopping Claude Code: the connection closes, unacknowledged lines stay with the
   * runner for the next daemon, and this child never reports an exit.
   */
  detach(): void {
    if (this.finished) return
    this.detached = true
    this.finished = true
    this.socket?.destroy()
  }

  get pid(): number | undefined {
    return this.childPid
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.finished) return false
    if (this.childPid === undefined && this.runnerPid !== undefined) {
      // Not answered yet: a K would wait in this process, and be lost should it exit first (a shutdown deadline). The
      // runner stops Claude Code itself on TERM (KILL after 5 s), or ends before starting it.
      try {
        process.kill(this.runnerPid, 'SIGTERM')
      } catch {}
      return true
    }
    const name = signal === 'SIGKILL' ? 'KILL' : signal === 'SIGINT' ? 'INT' : 'TERM'
    this.send(`K ${name}`)
    return true
  }

  private connect(startedAt: number, retry: boolean): void {
    if (this.finished) return
    const socket = connect(this.socketPath)
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy()
      if (this.socket === socket) return this.lost(error.message)
      // A runner just started may not listen yet; one left by a previous daemon either answers or is gone.
      if (retry && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') && Date.now() - startedAt < CONNECT_TIMEOUT_MS) {
        setTimeout(() => this.connect(startedAt, retry), CONNECT_RETRY_MS)
        return
      }
      this.fail(`Unable to reach cotta-runner at ${this.socketPath}: ${error.message}`)
    })
    socket.once('connect', () => {
      // Detached or failed while connecting: this connection is not wanted.
      if (this.finished) {
        socket.destroy()
        return
      }
      this.socket = socket
      socket.on('data', (chunk: Buffer) => this.receive(chunk))
      // After the exit, the runner closing the connection means it is done with its log.
      socket.once('close', () => {
        if (this.detached) return
        if (this.finished) this.removeLog()
        else this.lost('connection closed')
      })
    })
  }

  private receive(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    let newline = this.buffer.indexOf(10)
    while (newline !== -1 && !this.finished) {
      const line = this.buffer.subarray(0, newline)
      this.buffer = this.buffer.subarray(newline + 1)
      try {
        this.line(line)
      } catch (error) {
        this.fail(`Invalid cotta-runner line: ${error instanceof Error ? error.message : String(error)}`)
      }
      newline = this.buffer.indexOf(10)
    }
  }

  private line(line: Buffer): void {
    const kind = line.length >= 1 ? String.fromCharCode(line[0] as number) : ''
    const body = line.subarray(2)
    if (this.detached) return
    if (kind === 'H') {
      const hello = JSON.parse(body.toString('utf8')) as { runner?: string; protocol?: number; pid?: number }
      if (hello.runner !== 'cotta-runner' || hello.protocol !== RUNNER_PROTOCOL) {
        this.fail(`Unsupported cotta-runner (protocol ${String(hello.protocol)}).`)
        return
      }
      this.childPid = typeof hello.pid === 'number' ? hello.pid : undefined
      rmSync(this.errorPath, { force: true })
      this.socket?.write(`R ${this.ackedSeq}\n`)
      for (const queued of this.outgoing.splice(0)) this.socket?.write(queued)
      this.emit('spawn')
      return
    }
    if (kind === 'S') {
      this.stderr.write(Buffer.concat([body, Buffer.from('\n')]))
      return
    }
    if (kind === 'O') {
      const space = body.indexOf(32)
      const seq = Number(body.subarray(0, space === -1 ? body.length : space).toString())
      if (!Number.isSafeInteger(seq) || seq <= this.lastSeq) return
      this.lastSeq = seq
      this.emit('line', space === -1 ? Buffer.alloc(0) : Buffer.from(body.subarray(space + 1)), seq)
      return
    }
    if (kind === 'X') {
      this.exit = JSON.parse(body.toString('utf8')) as RunnerExit
      // Claude Code is gone: nothing it wrote can be needed again, and the runner exits once all is acknowledged.
      this.acknowledge(this.lastSeq)
      // The runner keeps its log open, so its last lines go to the removed file; nothing is left behind.
      this.removeLog()
      this.finish()
    }
  }

  /** Lets the runner drop every line up to `seq`; called by the transport once they are safely handled. */
  acknowledge(seq: number): void {
    if (seq <= this.ackedSeq || !this.socket || this.socket.destroyed) return
    this.ackedSeq = seq
    this.socket.write(`A ${seq}\n`)
  }

  private send(line: string): void {
    const framed = `${line}\n`
    if (this.socket && this.childPid !== undefined && !this.socket.destroyed) this.socket.write(framed)
    else this.outgoing.push(framed)
  }

  private flushed(callback: (error?: Error | null) => void): void {
    const socket = this.socket
    if (this.finished) callback(new Error('Claude Code CLI exited.'))
    else if (socket && this.childPid !== undefined && socket.writableNeedDrain) {
      // Whichever comes first: the socket drains, or it goes away (and the write with it).
      const settle = (error?: Error) => {
        socket.off('drain', drained)
        socket.off('close', closed)
        callback(error)
      }
      const drained = () => settle()
      const closed = () => settle(new Error('cotta-runner connection closed.'))
      socket.once('drain', drained)
      socket.once('close', closed)
    } else callback()
  }

  private lost(reason: string): void {
    if (this.finished) return
    this.stderr.write(`cotta-runner ${reason} before Claude Code exited.\n`)
    this.exit = { code: 1 }
    this.finish()
  }

  private fail(message: string): void {
    if (this.finished) return
    // Once Claude Code is known (the runner answered), a failure ends it like a lost connection: with exit and close,
    // which the transport waits for. Before, the error alone ends the transport.
    if (this.childPid !== undefined) {
      this.stderr.write(`${message}\n`)
      this.exit = { code: 1 }
      this.finish()
      return
    }
    this.finished = true
    this.emit('error', new Error(message))
    this.stdout.end()
    this.stderr.end()
    this.cleanup()
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    const signal = typeof this.exit?.signal === 'string' ? (this.exit.signal as NodeJS.Signals) : null
    const code = signal ? null : (this.exit?.code ?? null)
    this.emit('exit', code, signal)
    this.stdout.end()
    this.stderr.end()
    let ended = 0
    const done = () => {
      if (++ended < 2) return
      this.emit('close', code, signal)
    }
    this.stdout.once('end', done)
    this.stderr.once('end', done)
    this.cleanup()
  }

  private cleanup(): void {
    // The runner removes its socket and spool and then closes the connection; the log is ours to remove.
    setTimeout(() => {
      this.socket?.end()
      this.removeLog()
    }, 1_000).unref()
  }

  private get errorPath(): string {
    return `${this.socketPath}.err`
  }

  private removeLog(): void {
    rmSync(`${this.socketPath}.log`, { force: true })
    rmSync(this.errorPath, { force: true })
  }
}
