import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { clientAuthMessageText } from '@cotta/shared'
import type { LocalMachineAction, LocalMachineState } from '../shared/local-machine.js'
import type { ClientIdentity } from './client-identity.js'

/** `cotta status --json` (apps/daemon/src/cli.ts). */
type DaemonStatus = {
  version: string
  running: boolean
  url: string | null
  machine: { publicKey: string; fingerprint: string; machineId: string | null; cloudUrl: string | null }
}

export type CliResult = { code: number | null; stdout: string; stderr: string }

/** How this app runs the daemon's `cotta` command; injected so tests use a fake. */
export type DaemonCli = {
  /** Whether a `cotta` command is there to run. */
  available(): boolean
  run(args: string[]): Promise<CliResult>
  /** Starts a long-running command and reports each output line. */
  spawn(args: string[], onLine: (line: string) => void): { done: Promise<number | null>; cancel(): void }
}

export function createDaemonCli(command: string): DaemonCli {
  return {
    available: () => existsSync(command),
    run: (args) =>
      new Promise((resolve) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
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
      const child: ChildProcess = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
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

/** What this app remembers about the local machine: its key as first seen over the trusted local path (`known_hosts`). */
type KnownMachine = { publicKey: string; fingerprint: string }

type Session = { token: string; expiresAtMs: number; daemonUrl: string }

const SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000

export type LocalMachineOptions = {
  cli: DaemonCli
  identity: () => Promise<ClientIdentity>
  /** Where the known machine key is kept. */
  knownMachineFile: string
  /** Starts the daemon: a login service when installed, `cotta start` for a development checkout. */
  startArgs: string[]
  /** Installs the bundled daemon; absent when there is nothing to install (development). */
  install?: () => Promise<CliResult>
  openExternal: (url: string) => void
  fetch?: typeof fetch
  now?: () => number
  clientName?: string
  /** How long Start waits for the daemon to listen, and how often it checks. */
  startTimeoutMs?: number
  pollIntervalMs?: number
}

const START_TIMEOUT_MS = 2 * 60 * 1000

/**
 * The daemon on this Mac, from installed to connected: running, registered to the account, and this app paired as a
 * trusted client. Pairing is approved by running `cotta clients approve` locally — the trusted path, like
 * `ssh-copy-id` — and the daemon's key is checked against the one `cotta status` reported locally, so a different
 * process on the port cannot pose as the machine.
 */
export class LocalMachine {
  private state: LocalMachineState = { phase: 'checking' }
  private readonly listeners = new Set<(state: LocalMachineState) => void>()
  private session: Session | null = null
  private registration: { cancel(): void } | null = null
  private refreshing: Promise<void> | null = null
  private readonly fetch: typeof fetch
  private readonly now: () => number

  constructor(private readonly options: LocalMachineOptions) {
    this.fetch = options.fetch ?? fetch
    this.now = options.now ?? Date.now
  }

  current(): LocalMachineState {
    return this.state
  }

  subscribe(listener: (state: LocalMachineState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(state: LocalMachineState): void {
    this.state = state
    for (const listener of this.listeners) listener(state)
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
      if (!this.options.cli.available()) {
        this.set({ phase: 'not_installed', canInstall: Boolean(this.options.install) })
        return
      }
      const status = await this.status()
      if (!status.running || !status.url) {
        this.session = null
        this.set({ phase: 'not_running' })
        return
      }
      if (!status.machine.machineId) {
        if (this.state.phase !== 'registering') this.set({ phase: 'unregistered', fingerprint: status.machine.fingerprint })
        return
      }
      await this.ensureSession(status)
      this.set({ phase: 'ready', machine: { fingerprint: status.machine.fingerprint, machineId: status.machine.machineId, daemonUrl: status.url } })
    } catch (error) {
      this.session = null
      this.set({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  async act(action: LocalMachineAction): Promise<void> {
    if (action === 'retry') return this.refresh()
    if (action === 'install' && this.options.install) {
      this.set({ phase: 'installing' })
      const result = await this.options.install()
      if (result.code !== 0) return this.set({ phase: 'error', message: `Installing the Cotta daemon failed: ${lastLine(result)}` })
      return this.refresh()
    }
    if (action === 'start') {
      if (this.state.phase === 'starting') return
      this.set({ phase: 'starting' })
      const result = await this.options.cli.run(this.options.startArgs)
      if (result.code !== 0) return this.set({ phase: 'error', message: `Starting the Cotta daemon failed: ${lastLine(result)}` })
      // The service returns at once; the daemon listens only after indexing transcripts, which can take a while.
      const deadline = this.now() + (this.options.startTimeoutMs ?? START_TIMEOUT_MS)
      while (this.now() < deadline) {
        const status = await this.status().catch(() => null)
        if (status?.running && status.url) break
        await new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs ?? 1000))
      }
      return this.refresh()
    }
    if (action === 'register') return this.register()
    if (action === 'cancel_register') {
      this.registration?.cancel()
      this.registration = null
      return this.refresh()
    }
  }

  /** Runs `cotta register` and opens its approval link in the browser; the step ends when the CLI does. */
  private async register(): Promise<void> {
    if (this.registration || this.state.phase !== 'unregistered') return
    const fingerprint = this.state.fingerprint
    let opened = false
    const update = (userCode: string | null, verificationUrl: string | null) => this.set({ phase: 'registering', fingerprint, userCode, verificationUrl })
    update(null, null)
    let state = { userCode: null as string | null, verificationUrl: null as string | null }
    const run = this.options.cli.spawn(['register', '--name', this.options.clientName ?? hostname()], (line) => {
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
      this.set({ phase: 'error', message: 'Registration did not finish (the code expired or was not approved). Try again.' })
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

  /** A session token for the local daemon, signing in (and pairing first, if needed) when there is none. */
  private async ensureSession(status: DaemonStatus): Promise<Session> {
    const daemonUrl = status.url as string
    if (this.session && this.session.daemonUrl === daemonUrl && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    const known = this.known()
    // `cotta status` ran locally as this user: the trusted source of the machine's key.
    if (known && known.publicKey !== status.machine.publicKey) {
      throw new Error(
        `This Mac's Cotta identity changed (now ${status.machine.fingerprint}, was ${known.fingerprint}). If you reset it on purpose, remove ${this.options.knownMachineFile} and reconnect.`,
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
    if (challenge.body.machine?.fingerprint !== status.machine.fingerprint) throw new Error('The server on the daemon port is not this Mac’s Cotta daemon.')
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
    if (request.body.machine?.publicKey !== status.machine.publicKey) throw new Error('The server on the daemon port is not this Mac’s Cotta daemon.')
    const approved = await this.options.cli.run(['clients', 'approve', request.body.code, '--yes'])
    if (approved.code !== 0) throw new Error(`Approving this app on the daemon failed: ${lastLine(approved)}`)
  }

  /**
   * The current session for a request to forward, signing in again if it lapsed. `stale` is a token the daemon just
   * refused (restarted, revoked), so a fresh one is made instead of returning it again.
   */
  async sessionFor(stale?: string): Promise<Session | null> {
    if (this.session && this.session.token !== stale && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    if (this.session?.token === stale) this.session = null
    await this.refresh()
    return this.state.phase === 'ready' ? this.session : null
  }
}

function lastLine(result: CliResult): string {
  return (result.stderr.trim() || result.stdout.trim()).split('\n').at(-1) || `exit ${result.code}`
}
