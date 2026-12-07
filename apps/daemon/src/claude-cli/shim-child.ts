import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { databasePath } from '../cotta-home.js'

/** What CliTransport needs from Claude Code's process: a ChildProcess, or Claude Code held by cotta-shim. */
export interface ClaudeChild extends EventEmitter {
  readonly pid?: number | undefined
  readonly stdin: Writable
  readonly stdout: NodeJS.ReadableStream
  readonly stderr: NodeJS.ReadableStream
  kill(signal?: NodeJS.Signals): boolean
  /** With a shim: stdout arrives as `line` events (raw line, sequence number) and is acknowledged up to `seq`. */
  acknowledge?(seq: number): void
}

/**
 * The shim protocols this daemon speaks (crates/cotta-shim/PROTOCOL.md): the current one, which the shims it starts speak,
 * and, for one release after a change, the previous one, held by shims a previous daemon left running. Raise
 * SHIM_PROTOCOL with the shim's PROTOCOL; a test checks they agree. A shim outside the range is left alone.
 */
export const SHIM_PROTOCOL: number = 2
export const SHIM_PROTOCOL_MIN: number = 2
const CONNECT_TIMEOUT_MS = 10_000
const CONNECT_RETRY_MS = 25
// macOS limits a unix socket path to 104 bytes (Linux 108).
const MAX_SOCKET_PATH = 100

/**
 * The cotta-shim binary: COTTA_SHIM_PATH, the installed tarball's bin/cotta-shim, or a cargo build in this
 * checkout. Null when there is none (Claude Code cannot start then).
 */
export function resolveShimExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.COTTA_SHIM_PATH, env.COTTA_INSTALL_ROOT ? join(env.COTTA_INSTALL_ROOT, 'bin/cotta-shim') : undefined]
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../crates/target')
  candidates.push(join(checkout, 'release/cotta-shim'), join(checkout, 'debug/cotta-shim'))
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate
  return null
}

const buildsByExecutable = new Map<string, string | null>()

/**
 * The build of the shim at `executable` (`<version>+<source hash>`, from `cotta-shim --version`), asked once per file
 * (a rebuild in a checkout is asked again). Null when it does not say (an older shim, or none there).
 */
export function shimBuild(executable: string | null = resolveShimExecutable()): string | null {
  if (!executable) return null
  let key: string
  try {
    const stat = statSync(executable)
    key = `${executable}\0${stat.mtimeMs}\0${stat.size}`
  } catch {
    return null
  }
  if (buildsByExecutable.has(key)) return buildsByExecutable.get(key) ?? null
  const probe = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5_000 })
  const build = probe.status === 0 ? (/^cotta-shim (\S+) protocol \d+$/m.exec(probe.stdout)?.[1] ?? null) : null
  buildsByExecutable.set(key, build)
  return build
}

/** Where shim sockets live: `shims/` next to the database, or a per-user temp directory when that path is too long. */
export function shimSocketDirectory(): string {
  // Absolute: the shim binds the path from its own working directory.
  const preferred = join(dirname(resolve(databasePath())), 'shims')
  if (preferred.length + 18 <= MAX_SOCKET_PATH) return preferred
  return join('/tmp', `cotta-shims-${process.getuid?.() ?? 'user'}`)
}

/**
 * The shim directory holds sockets to Claude Code and its spooled output: it must be this user's own and closed to
 * others. A directory another user made first (the /tmp fallback is a predictable path) is refused, not used.
 */
function assertPrivateDirectory(directory: string): void {
  const info = lstatSync(directory)
  const uid = process.getuid?.()
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0)
    throw new Error(`Refusing to use ${directory} for cotta-shim: it must be a directory owned by this user with mode 0700.`)
}

/**
 * Removes what shims that are gone (their socket is) left beside it: the log of one killed, or of one this daemon
 * exited too soon to clean up after; a killed one's spooled output; and a terminal's record of itself (`.json`).
 */
export function removeStaleShimLogs(directory = shimSocketDirectory()): void {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return
  }
  for (const name of names) {
    const socket = name.replace(/\.(log|err|json|spool)$/, '')
    if (socket !== name && socket.endsWith('.sock') && !names.includes(socket)) rmSync(join(directory, name), { force: true })
  }
}

type ShimExit = { code?: number; signal?: string | number }

let systemdScope: boolean | undefined
/**
 * Under a systemd service, restarting the unit stops every process in its control group; the shim moves to a scope
 * of its own (as the updater does) so it outlives the daemon.
 */
export function inSystemdService(): boolean {
  if (process.platform !== 'linux' || !process.env.INVOCATION_ID) return false
  systemdScope ??= spawnSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { stdio: 'ignore', timeout: 5_000 }).status === 0
  return systemdScope
}

export type ShimLaunch = { shim: string; command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; socketDirectory?: string }

/**
 * Claude Code started by cotta-shim and reached over its socket (crates/cotta-shim/PROTOCOL.md), presented as a child
 * process: stdout carries the shim's numbered lines (acknowledged once handed on), stdin becomes `I` lines.
 */
export class ShimChild extends EventEmitter implements ClaudeChild {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin: Writable
  readonly socketPath: string
  private childPid: number | undefined
  /** What the shim said it is in its greeting; null until then. */
  private hello: { protocol: number; version: string | null } | null = null
  /** The shim process this child started (not when taking one over): signalled directly before it has answered. */
  private shimPid: number | undefined
  private socket: Socket | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private outgoing: string[] = []
  private lastSeq = 0
  private ackedSeq = 0
  private exit: ShimExit | null = null
  private finished = false
  private detached = false

  /** Starts Claude Code under a new shim, or (with a socket path) takes over a shim a previous daemon started. */
  constructor(target: ShimLaunch | { attach: string }) {
    super()
    if ('attach' in target) this.socketPath = target.attach
    else {
      const directory = target.socketDirectory ?? shimSocketDirectory()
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
    const shimArgs = ['claude', '--socket', this.socketPath, ...(target.cwd ? ['--cwd', target.cwd] : []), '--', target.command, ...target.args]
    // The shim calls setsid() itself; detached and no shared stdio so it outlives this process.
    const [file, args] = inSystemdService() ? ['systemd-run', ['--user', '--scope', '--quiet', target.shim, ...shimArgs]] : [target.shim, shimArgs]
    // The shim reports a failure to start on stderr; kept in a file beside the socket until it answers.
    const errors = openSync(this.errorPath, 'w', 0o600)
    let process_: ReturnType<typeof spawn>
    try {
      process_ = spawn(file, args, { env: target.env, stdio: ['ignore', 'ignore', errors], detached: true })
    } finally {
      closeSync(errors)
    }
    process_.unref()
    this.shimPid = process_.pid
    process_.once('error', (error) => this.fail(`Unable to run cotta-shim: ${error.message}`))
    process_.once('exit', (code, signal) => {
      // The shim exits on its own only after the client has acknowledged everything; earlier means it failed to start.
      if (this.socket || this.finished) return
      let reason = ''
      try {
        reason = readFileSync(this.errorPath, 'utf8').trim().slice(-2_000)
      } catch {}
      this.fail(`cotta-shim exited before it accepted a connection (${signal ?? code})${reason ? `: ${reason}` : '.'}`)
    })
    this.connect(Date.now(), true)
  }

  /**
   * Lets go of the shim without stopping Claude Code: the connection closes, unacknowledged lines stay with the
   * shim for the next daemon, and this child never reports an exit.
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
    if (this.childPid === undefined && this.shimPid !== undefined) {
      // Not answered yet: a K would wait in this process, and be lost should it exit first (a shutdown deadline). The
      // shim stops Claude Code itself on TERM (KILL after 5 s), or ends before starting it.
      try {
        process.kill(this.shimPid, 'SIGTERM')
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
      // A shim just started may not listen yet; one left by a previous daemon either answers or is gone.
      if (retry && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') && Date.now() - startedAt < CONNECT_TIMEOUT_MS) {
        setTimeout(() => this.connect(startedAt, retry), CONNECT_RETRY_MS)
        return
      }
      // Nothing listens: the shim was killed (SIGKILL, out of memory) and left its socket and spool, which nobody else
      // removes. Its log goes with the failure's cleanup.
      if (error.code === 'ECONNREFUSED') {
        rmSync(this.socketPath, { force: true })
        rmSync(`${this.socketPath}.spool`, { force: true })
      }
      this.fail(`Unable to reach cotta-shim at ${this.socketPath}: ${error.message}`)
    })
    socket.once('connect', () => {
      // Detached or failed while connecting: this connection is not wanted.
      if (this.finished) {
        socket.destroy()
        return
      }
      this.socket = socket
      socket.on('data', (chunk: Buffer) => this.receive(chunk))
      // After the exit, the shim closing the connection means it is done with its log.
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
        this.fail(`Invalid cotta-shim line: ${error instanceof Error ? error.message : String(error)}`)
      }
      newline = this.buffer.indexOf(10)
    }
  }

  private line(line: Buffer): void {
    const kind = line.length >= 1 ? String.fromCharCode(line[0] as number) : ''
    const body = line.subarray(2)
    if (this.detached) return
    if (kind === 'H') {
      const hello = JSON.parse(body.toString('utf8')) as { shim?: string; protocol?: unknown; mode?: unknown; version?: unknown; pid?: number }
      if (hello.shim !== 'cotta-shim' || hello.mode !== 'claude') {
        this.fail(`What listens at ${this.socketPath} is not a cotta-shim this daemon knows (perhaps one from an older Cotta); leaving it alone.`)
        return
      }
      if (typeof hello.protocol !== 'number' || hello.protocol < SHIM_PROTOCOL_MIN || hello.protocol > SHIM_PROTOCOL) {
        const range = SHIM_PROTOCOL_MIN === SHIM_PROTOCOL ? `${SHIM_PROTOCOL}` : `${SHIM_PROTOCOL_MIN}–${SHIM_PROTOCOL}`
        this.fail(`cotta-shim at ${this.socketPath} speaks protocol ${String(hello.protocol)}; this daemon speaks ${range}. Leaving it alone.`)
        return
      }
      this.hello = { protocol: hello.protocol, version: typeof hello.version === 'string' ? hello.version : null }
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
      this.exit = JSON.parse(body.toString('utf8')) as ShimExit
      // Claude Code is gone: nothing it wrote can be needed again, and the shim exits once all is acknowledged.
      this.acknowledge(this.lastSeq)
      // The shim keeps its log open, so its last lines go to the removed file; nothing is left behind.
      this.removeLog()
      this.finish()
    }
  }

  /**
   * Whether this shim is older than the one the daemon would start now: an earlier protocol, or another build. Such a
   * shim is retired once idle, so the next turn runs under the current one. False until the shim has greeted, and
   * when the current build is unknown.
   */
  outdated(currentBuild: string | null = shimBuild()): boolean {
    if (!this.hello) return false
    if (this.hello.protocol < SHIM_PROTOCOL) return true
    return currentBuild !== null && this.hello.version !== currentBuild
  }

  /** Lets the shim drop every line up to `seq`; called by the transport once they are safely handled. */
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
      const closed = () => settle(new Error('cotta-shim connection closed.'))
      socket.once('drain', drained)
      socket.once('close', closed)
    } else callback()
  }

  private lost(reason: string): void {
    if (this.finished) return
    this.stderr.write(`cotta-shim ${reason} before Claude Code exited.\n`)
    this.exit = { code: 1 }
    this.finish()
  }

  private fail(message: string): void {
    if (this.finished) return
    // Once Claude Code is known (the shim answered), a failure ends it like a lost connection: with exit and close,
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
    // The shim removes its socket and spool and then closes the connection; the log is ours to remove.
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
