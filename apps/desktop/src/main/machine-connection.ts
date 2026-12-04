import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { clientAuthMessageText, compareVersions } from '@cotta/shared'
import type { MachineAction, MachineState } from '../shared/machines.js'
import type { ClientIdentity } from './client-identity.js'

/** `cotta status --json` (apps/daemon/src/cli.ts). */
export type DaemonStatus = {
  /** The installed `cotta`'s version (not necessarily the running daemon's: an install replaces it first). */
  version: string
  running: boolean
  url: string | null
  /** The running daemon's process; a restart changes it. */
  pid?: number | null
  machine: { publicKey: string; fingerprint: string; machineId: string | null; cloudUrl: string | null }
}

export type CliResult = { code: number | null; stdout: string; stderr: string }

/** How this app runs the daemon's `cotta` command; injected so tests use a fake. */
export type DaemonCli = {
  /** Whether a `cotta` command is there to run (over SSH: rejects when the host cannot be reached). */
  available(): boolean | Promise<boolean>
  run(args: string[]): Promise<CliResult>
  /** Starts a long-running command and reports each output line. */
  spawn(args: string[], onLine: (line: string) => void): { done: Promise<number | null>; cancel(): void }
}

/** The installed `cotta` command on this Mac. */
export function createDaemonCli(command: string): DaemonCli {
  return createProcessCli(
    command,
    (args) => args,
    () => existsSync(command),
  )
}

/** A `cotta` command run as `command ...toArgv(args)`: directly, or through `ssh` with the command line for the host. */
export function createProcessCli(command: string, toArgv: (args: string[]) => string[], available: DaemonCli['available'], run: typeof spawn = spawn): DaemonCli {
  return {
    available,
    run: (args) =>
      new Promise((resolve) => {
        const child = run(command, toArgv(args), { stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => {
          stdout += chunk
        })
        child.stderr.on('data', (chunk) => {
          stderr += chunk
        })
        child.on('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }))
        child.on('close', (code) => resolve({ code, stdout, stderr }))
      }),
    spawn(args, onLine) {
      const child: ChildProcess = run(command, toArgv(args), { stdio: ['ignore', 'pipe', 'pipe'] })
      let buffered = ''
      const feed = (chunk: Buffer) => {
        buffered += chunk.toString('utf8')
        const lines = buffered.split('\n')
        buffered = lines.pop() ?? ''
        for (const line of lines) onLine(line)
      }
      child.stdout?.on('data', feed)
      child.stderr?.on('data', feed)
      const done = new Promise<number | null>((resolve) => {
        child.on('error', () => resolve(null))
        child.on('close', (code) => resolve(code))
      })
      return { done, cancel: () => child.kill('SIGTERM') }
    },
  }
}

/** What this app remembers about a machine: its key as first seen over a trusted path (locally, or over verified SSH). */
type KnownMachine = { publicKey: string; fingerprint: string }

type Session = { token: string; expiresAtMs: number; daemonUrl: string }

const SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000
const START_TIMEOUT_MS = 2 * 60 * 1000
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000]
/** How long an automatic update may take to download, install and restart the daemon (as long as Settings waits). */
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000

export type MachineConnectionOptions = {
  cli: DaemonCli
  identity: () => Promise<ClientIdentity>
  /** Where the known machine key is kept. */
  knownMachineFile: string
  /** What the machine is called in messages: "This Mac", or the SSH destination. */
  label: string
  /** Starts the daemon: a login service when installed, `cotta start` for a development checkout. */
  startArgs: string[]
  /** Installs the daemon; absent when there is nothing to install (development). */
  install?: () => Promise<CliResult>
  /** The line to run on the machine to install the daemon by hand, shown beside Install. */
  manualInstallCommand?: string
  /** The name the machine registers with; absent lets the daemon use its own hostname. */
  registerName?: string
  /**
   * Checks to pass before talking to the daemon (SSH: the host key). Returns the state to stop in, or null to go on;
   * a thrown error is shown as the connection failing.
   */
  preflight?: () => Promise<MachineState | null>
  /** Keeps the host keys the user confirmed in the `host_unknown` step. */
  trustHost?: () => void
  /** Opens the way to the running daemon and returns its URL: as reported locally, or an SSH tunnel to it. */
  connect?: (status: DaemonStatus) => Promise<string>
  openExternal: (url: string) => void
  fetch?: typeof fetch
  now?: () => number
  /** This Mac's name, shown on the daemon as "Cotta Desktop on <name>". */
  clientName?: string
  /** How long Start waits for the daemon to listen, and how often it checks. */
  startTimeoutMs?: number
  pollIntervalMs?: number
  /** Waits between attempts to reconnect after a lost connection; the last repeats. */
  reconnectDelaysMs?: number[]
  /**
   * While connected, checks the daemon answers (`/api/health`) this often, within `timeoutMs`. A tunnel whose network
   * went away keeps accepting connections that never answer, so a dropped SSH link only shows this way.
   */
  probe?: { intervalMs: number; timeoutMs: number }
  /** Collects what explains a daemon that did not start: its service status and last log lines. */
  diagnose?: () => Promise<string>
  /** Called when the connection is found lost, before reconnecting (SSH: closes the stale tunnel). */
  onLost?: () => void
  /**
   * The release this machine's daemon is updated to when it runs an older one (This Mac, in the installed app: the
   * daemon follows the app). Absent: the machine is never updated on its own (SSH and direct machines, development).
   */
  followVersion?: string
  /** How long an automatic update may take before connecting to whatever runs. */
  updateTimeoutMs?: number
}

/**
 * One machine's daemon, from installed to connected: running, registered to the account, and this app paired as a
 * trusted client. Pairing is approved by running `cotta clients approve` on the machine itself — locally or over SSH,
 * the trusted paths, like `ssh-copy-id` — and the daemon's key is checked against the one `cotta status` reported
 * there, so a different process on the port (or at the end of the tunnel) cannot pose as the machine.
 */
export class MachineConnection {
  private state: MachineState = { phase: 'checking' }
  private readonly listeners = new Set<(state: MachineState) => void>()
  private session: Session | null = null
  private registration: { cancel(): void } | null = null
  private refreshing: Promise<void> | null = null
  /** Set while reconnecting after a lost connection: failures then wait and retry instead of stopping in error. */
  private reconnectAttempt: number | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private probeTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  /** Versions an automatic update was tried for in this run, so a failed one is not retried in a loop. */
  private readonly updatesTried = new Set<string>()
  private readonly fetch: typeof fetch
  private readonly now: () => number

  constructor(private readonly options: MachineConnectionOptions) {
    this.fetch = options.fetch ?? fetch
    this.now = options.now ?? Date.now
  }

  current(): MachineState {
    return this.state
  }

  subscribe(listener: (state: MachineState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(state: MachineState): void {
    if (this.disposed) return
    this.state = state
    if (state.phase === 'ready') this.startProbe(state.machine.daemonUrl)
    else this.stopProbe()
    for (const listener of this.listeners) listener(state)
  }

  private startProbe(daemonUrl: string): void {
    const probe = this.options.probe
    if (!probe || this.probeTimer) return
    let inFlight = false
    this.probeTimer = setInterval(async () => {
      if (inFlight) return
      inFlight = true
      try {
        const response = await this.fetch(`${daemonUrl}/api/health`, { signal: AbortSignal.timeout(probe.timeoutMs) })
        if (!response.ok) throw new Error(`status ${response.status}`)
      } catch (error) {
        if (this.state.phase === 'ready' && this.state.machine.daemonUrl === daemonUrl) {
          const timedOut = error instanceof Error && error.name === 'TimeoutError'
          this.connectionLost(timedOut ? `${this.options.label} stopped answering.` : `${this.options.label} could not be reached.`)
        }
      } finally {
        inFlight = false
      }
    }, probe.intervalMs)
  }

  private stopProbe(): void {
    if (this.probeTimer) clearInterval(this.probeTimer)
    this.probeTimer = null
  }

  /** Works out the current step and takes the automatic ones (pairing, signing in). */
  refresh(): Promise<void> {
    this.refreshing ??= this.advance().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async advance(): Promise<void> {
    try {
      const stop = this.options.preflight ? await this.options.preflight() : null
      if (stop) return this.set(stop)
      if (!(await this.options.cli.available()))
        return this.set({ phase: 'not_installed', canInstall: Boolean(this.options.install), ...(this.options.manualInstallCommand ? { command: this.options.manualInstallCommand } : {}) })
      const status = await this.status()
      if (!status.running || !status.url) {
        this.session = null
        return this.set({ phase: 'not_running' })
      }
      if (!status.machine.machineId) {
        if (this.state.phase !== 'registering') this.set({ phase: 'unregistered', fingerprint: status.machine.fingerprint })
        return
      }
      const daemonUrl = this.options.connect ? await this.options.connect(status) : status.url
      const session = await this.ensureSession(status, daemonUrl)
      const target = this.options.followVersion
      if (target && compareVersions(status.version, target) < 0 && !this.updatesTried.has(target)) {
        this.updatesTried.add(target)
        // Connected to the old daemon only to ask it to update; the page connects once the new one runs.
        if (await this.update(status, session, target)) return this.advance()
      }
      this.reconnectAttempt = null
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      this.set({ phase: 'ready', machine: { fingerprint: status.machine.fingerprint, machineId: status.machine.machineId, daemonUrl } })
    } catch (error) {
      this.session = null
      const message = error instanceof Error ? error.message : String(error)
      if (this.reconnectAttempt !== null) this.scheduleReconnect(message)
      else this.set({ phase: 'error', message })
    }
  }

  /**
   * The way to a connected machine broke (the SSH tunnel exited, a request could not reach the daemon). Reconnects
   * with backoff; the page keeps its state and resends nothing on its own.
   */
  connectionLost(message: string): void {
    if (this.state.phase !== 'ready' && this.state.phase !== 'reconnecting') return
    this.session = null
    this.options.onLost?.()
    this.reconnectAttempt ??= 0
    this.scheduleReconnect(message)
  }

  private scheduleReconnect(message: string): void {
    if (this.disposed) return
    const delays = this.options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS
    const attempt = this.reconnectAttempt ?? 0
    const delay = delays[Math.min(attempt, delays.length - 1)] ?? 1000
    this.reconnectAttempt = attempt + 1
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.refresh()
    }, delay)
    this.set({ phase: 'reconnecting', message, retryAtMs: this.now() + delay })
  }

  /** Stops reconnecting and any registration in progress; the machine is being removed. */
  dispose(): void {
    this.stopProbe()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.registration?.cancel()
    this.disposed = true
  }

  async act(action: MachineAction): Promise<void> {
    if (action === 'retry') {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      return this.refresh()
    }
    if (action === 'trust_host') {
      if (this.state.phase !== 'host_unknown' || !this.options.trustHost) return
      this.options.trustHost()
      return this.refresh()
    }
    if (action === 'install' && this.options.install) {
      this.set({ phase: 'installing' })
      const result = await this.options.install()
      if (result.code !== 0) return this.set({ phase: 'error', message: `Installing the Cotta daemon failed: ${lastLine(result)}`, details: outputTail(result) })
      return this.refresh()
    }
    if (action === 'start') {
      if (this.state.phase === 'starting') return
      this.set({ phase: 'starting' })
      const result = await this.options.cli.run(this.options.startArgs)
      if (result.code !== 0) return this.set({ phase: 'error', message: `Starting the Cotta daemon failed: ${lastLine(result)}` })
      // The service returns at once; the daemon listens only after indexing transcripts, which can take a while.
      const timeoutMs = this.options.startTimeoutMs ?? START_TIMEOUT_MS
      const deadline = this.now() + timeoutMs
      while (this.now() < deadline) {
        const status = await this.status().catch(() => null)
        if (status?.running && status.url) return this.refresh()
        await new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs ?? 1000))
      }
      const details = this.options.diagnose ? await this.options.diagnose().catch((error) => String(error)) : undefined
      return this.set({ phase: 'error', message: `The Cotta daemon on ${this.options.label} did not start within ${Math.round(timeoutMs / 1000)} seconds.`, details })
    }
    if (action === 'register') return this.register()
    if (action === 'cancel_register') {
      this.registration?.cancel()
      this.registration = null
      return this.refresh()
    }
  }

  /**
   * Asks the daemon to install `target` and restart on it (the same `POST /api/machine/update` as Settings' Update:
   * the daemon knows how it runs, and its installer outlives it), then waits until the new daemon answers. Running
   * turns carry on through the restart (cotta-shim holds them). Returns whether an update was started; a failed one
   * leaves the old daemon to connect to, with Settings offering the update and its log.
   */
  private async update(status: DaemonStatus, session: Session, target: string): Promise<boolean> {
    this.set({ phase: 'updating', from: status.version, to: target })
    const response = await this.fetch(`${session.daemonUrl}/api/machine/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ version: target }),
    }).catch((error: unknown) => ({ ok: false, status: 0, json: async () => ({ error: String(error) }) }))
    if (response.status !== 202) {
      const { error } = (await response.json().catch(() => ({}))) as { error?: string }
      // Another app started the same update: wait for it like this one's own. A source checkout does not update.
      if (error !== 'update_in_progress') {
        if (error !== 'not_an_installed_build') console.error(`[${this.options.label}] the daemon did not start updating to ${target}: ${error ?? response.status}`)
        return false
      }
    }
    this.session = null
    const timeoutMs = this.options.updateTimeoutMs ?? UPDATE_TIMEOUT_MS
    const deadline = this.now() + timeoutMs
    while (this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs ?? 1000))
      if (this.disposed) return true
      // `cotta status` reports the installed version as soon as the files are replaced: the daemon has restarted on it
      // only once another process answers.
      const now = await this.status().catch(() => null)
      if (now?.running && now.url && compareVersions(now.version, target) >= 0 && now.pid !== status.pid) return true
    }
    console.error(`[${this.options.label}] the daemon did not restart on ${target} within ${Math.round(timeoutMs / 1000)} seconds; see ~/.cotta/update.log`)
    return true
  }

  /** Runs `cotta register` and opens its approval link in the browser; the step ends when the CLI does. */
  private async register(): Promise<void> {
    if (this.registration || this.state.phase !== 'unregistered') return
    const fingerprint = this.state.fingerprint
    let opened = false
    const update = (userCode: string | null, verificationUrl: string | null) => this.set({ phase: 'registering', fingerprint, userCode, verificationUrl })
    update(null, null)
    let state = { userCode: null as string | null, verificationUrl: null as string | null }
    const name = this.options.registerName
    const output: string[] = []
    const run = this.options.cli.spawn(['register', ...(name ? ['--name', name] : [])], (line) => {
      output.push(line)
      if (output.length > 60) output.shift()
      const url = line.match(/https?:\/\/\S+\/activate\?code=([A-Z0-9-]+)/)
      if (url && !opened) {
        opened = true
        state = { verificationUrl: url[0], userCode: url[1] ?? null }
        update(state.userCode, state.verificationUrl)
        this.options.openExternal(url[0])
      }
    })
    this.registration = run
    const code = await run.done
    if (this.registration !== run) return
    this.registration = null
    if (code !== 0) {
      // Without a link the CLI never reached the cloud (network, proxy); with one, the code expired or was declined.
      const message = opened ? 'Registration did not finish (the code expired or was not approved). Try again.' : `Registering ${this.options.label} failed before it could reach your Cotta account.`
      this.set({ phase: 'error', message, details: output.join('\n').trim() || undefined })
      return
    }
    await this.refresh()
  }

  private async status(): Promise<DaemonStatus> {
    const result = await this.options.cli.run(['status', '--json'])
    if (result.code !== 0) throw new Error(`cotta status failed: ${lastLine(result)}`)
    try {
      return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '') as DaemonStatus
    } catch {
      throw new Error('cotta status --json printed something unexpected; is the installed daemon up to date?')
    }
  }

  /** The machine's identity fingerprint, once this app has seen its daemon. */
  knownFingerprint(): string | null {
    return this.state.phase === 'ready' ? this.state.machine.fingerprint : (this.known()?.fingerprint ?? null)
  }

  private known(): KnownMachine | null {
    try {
      return JSON.parse(readFileSync(this.options.knownMachineFile, 'utf8')) as KnownMachine
    } catch {
      return null
    }
  }

  private remember(machine: KnownMachine): void {
    mkdirSync(dirname(this.options.knownMachineFile), { recursive: true, mode: 0o700 })
    writeFileSync(this.options.knownMachineFile, `${JSON.stringify(machine, null, 2)}\n`, { mode: 0o600 })
  }

  private async post<T>(daemonUrl: string, path: string, body: unknown): Promise<{ status: number; body: T }> {
    const response = await this.fetch(`${daemonUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, body: (await response.json().catch(() => ({}))) as T }
  }

  /** A session token for the daemon at `daemonUrl`, signing in (and pairing first, if needed) when there is none. */
  private async ensureSession(status: DaemonStatus, daemonUrl: string): Promise<Session> {
    if (this.session && this.session.daemonUrl === daemonUrl && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    const known = this.known()
    // `cotta status` ran on the machine itself (locally, or over verified SSH): the trusted source of its key.
    if (known && known.publicKey !== status.machine.publicKey) {
      throw new Error(
        `${this.options.label}: the Cotta identity changed (now ${status.machine.fingerprint}, was ${known.fingerprint}). If it was reset on purpose, remove ${this.options.knownMachineFile} and reconnect.`,
      )
    }
    if (!known) this.remember({ publicKey: status.machine.publicKey, fingerprint: status.machine.fingerprint })
    const identity = await this.options.identity()
    let challenge = await this.post<{ nonce?: string; machine?: { fingerprint: string } }>(daemonUrl, '/api/clients/challenge', { clientId: identity.clientId })
    if (challenge.status === 403) {
      this.set({ phase: 'pairing' })
      await this.pair(daemonUrl, status, identity)
      challenge = await this.post(daemonUrl, '/api/clients/challenge', { clientId: identity.clientId })
    }
    if (challenge.status !== 200 || !challenge.body.nonce) throw new Error(`The daemon refused to sign this app in (${challenge.status}).`)
    if (challenge.body.machine?.fingerprint !== status.machine.fingerprint) throw new Error(`The server on the daemon port is not the Cotta daemon of ${this.options.label}.`)
    const signed = await this.post<{ token?: string; expiresAtMs?: number }>(daemonUrl, '/api/clients/session', {
      clientId: identity.clientId,
      nonce: challenge.body.nonce,
      signature: identity.sign(clientAuthMessageText(status.machine.fingerprint, identity.clientId, challenge.body.nonce)),
    })
    if (signed.status !== 200 || !signed.body.token || !signed.body.expiresAtMs) throw new Error(`Signing in to the daemon failed (${signed.status}).`)
    this.session = { token: signed.body.token, expiresAtMs: signed.body.expiresAtMs, daemonUrl }
    return this.session
  }

  private async pair(daemonUrl: string, status: DaemonStatus, identity: ClientIdentity): Promise<void> {
    const name = `Cotta Desktop on ${this.options.clientName ?? hostname()}`
    const request = await this.post<{ code?: string; machine?: { publicKey: string }; error?: string }>(daemonUrl, '/api/clients/pairings', { publicKey: identity.publicKey, name })
    if (request.status !== 201 || !request.body.code) throw new Error(`The daemon did not accept pairing (${request.body.error ?? request.status}).`)
    if (request.body.machine?.publicKey !== status.machine.publicKey) throw new Error(`The server on the daemon port is not the Cotta daemon of ${this.options.label}.`)
    const approved = await this.options.cli.run(['clients', 'approve', request.body.code, '--yes'])
    if (approved.code !== 0) throw new Error(`Approving this app on the daemon failed: ${lastLine(approved)}`)
  }

  /**
   * The current session for a request to forward, signing in again if it lapsed. `stale` is a token the daemon just
   * refused (restarted, revoked), so a fresh one is made instead of returning it again.
   */
  async sessionFor(stale?: string): Promise<Session | null> {
    // The daemon is being replaced: a request waits for no session, and the page retries once the machine is back.
    if (this.state.phase === 'updating') return null
    if (this.session && this.session.token !== stale && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    if (this.session?.token === stale) this.session = null
    await this.refresh()
    return this.state.phase === 'ready' ? this.session : null
  }
}

/** The last lines a command printed (stdout, then stderr), for an error's details. */
function outputTail(result: CliResult, lines = 30): string | undefined {
  const text = `${result.stdout}${result.stdout && result.stderr ? '\n' : ''}${result.stderr}`.trim()
  return text ? text.split('\n').slice(-lines).join('\n') : undefined
}

function lastLine(result: CliResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split('\n').at(-1) || `exit ${result.code}`
}
