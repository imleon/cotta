import { createHash, createHmac, randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import { connect, type TLSSocket } from 'node:tls'
import { clientAuthMessageText, DIRECT_PAIR_CODE_PATTERN, directPairProofText, directPairResponseSchema } from '@cotta/shared'
import { Agent, buildConnector, type Dispatcher, fetch as undiciFetch } from 'undici'
import type { MachineAction, MachineState } from '../shared/machines.js'
import type { ClientIdentity } from './client-identity.js'

/**
 * A machine this app reaches directly (stage 5, direct connections): its daemon listens with TLS on the address the
 * user gave, after they ran the command this app shows (with a one-time code) on the machine. Pairing proves the code
 * both ways, bound to the certificate; from then on every request goes only to that certificate.
 */

export const DEFAULT_DIRECT_PORT = 3443

/** What this app keeps about the machine once paired: the certificate and machine key it pins. */
export type DirectPin = { certificateFingerprint: string; machinePublicKey: string; machineFingerprint: string; machineId: string | null }

/**
 * A direct machine as saved in `machines.json`: where it was last reached, what it is called (its host name, or its
 * name in the user's account), and `pending`, the code shown before pairing (kept across restarts).
 */
export type SavedDirectMachine = { id: string; host: string; port: number; name?: string; pin?: DirectPin; pending?: { code: string; createdAtMs: number } }

/** `host` or `host:port` (IPv6 as `[addr]:port`), as the user typed it; null when it is not one. */
export function parseDirectAddress(input: string): { host: string; port: number } | null {
  const text = input.trim()
  const bracketed = text.match(/^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/)
  const plain = text.match(/^([A-Za-z0-9._-]+)(?::(\d{1,5}))?$/)
  const match = bracketed ?? plain
  if (!match || match[1]?.startsWith('-')) return null
  const port = match[2] ? Number(match[2]) : DEFAULT_DIRECT_PORT
  if (!(port > 0 && port < 65536)) return null
  return { host: match[1] as string, port }
}

export function directOrigin(host: string, port: number): string {
  return `https://${host.includes(':') ? `[${host}]` : host}:${port}`
}

export class CertificateMismatchError extends Error {
  constructor(readonly seen: string) {
    super(`The machine presented a different certificate (${seen}).`)
  }
}

/** Trust no longer holds (revoked, another identity): retrying cannot help, the user has to act. */
class DirectTrustError extends Error {}

/** A certificate mismatch, also when fetch wraps it as the cause of its own error. */
function isCertificateMismatch(error: unknown): boolean {
  for (let current = error; current; current = (current as { cause?: unknown }).cause) if (current instanceof CertificateMismatchError) return true
  return false
}

/** The certificate's fingerprint; `none` when the socket shows none (it never matches a pin). */
function fingerprintOf(socket: TLSSocket): string {
  const raw = socket.getPeerCertificate()?.raw
  return raw ? `sha256:${createHash('sha256').update(raw).digest('hex')}` : 'none'
}

/** The fingerprint of the certificate at host:port, before trusting anything there. */
export function peerFingerprint(host: string, port: number, timeoutMs = 4000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, rejectUnauthorized: false, ...(host.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host) ? {} : { servername: host }) }, () => {
      const seen = fingerprintOf(socket)
      socket.end()
      resolve(seen)
    })
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('timed out')))
    socket.on('error', reject)
  })
}

/**
 * `fetch` that only talks to the certificate `fingerprint`: the check runs once TLS is up and before any request byte
 * is sent, so a token never reaches another machine. Responses are the runtime's own `Response`, like `fetch`.
 */
export type PinnedFetch = typeof fetch & { close(): Promise<void> /** For WebSockets to the same machine. */; dispatcher: Dispatcher }

export function pinnedFetch(fingerprint: string): PinnedFetch {
  // No session resumption: a resumed TLS session shows no certificate to check, so every connection presents it.
  const connector = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 })
  const agent = new Agent({
    connect(options, callback) {
      connector(options, (error, socket) => {
        if (error || !socket) return callback(error ?? new Error('no socket'), null)
        const seen = fingerprintOf(socket as TLSSocket)
        if (seen !== fingerprint) {
          socket.destroy()
          return callback(new CertificateMismatchError(seen), null)
        }
        callback(null, socket)
      })
    },
  })
  const pinned = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await undiciFetch(input as string, { ...(init as object), dispatcher: agent } as Parameters<typeof undiciFetch>[1])
    const noBody = response.status === 101 || response.status === 204 || response.status === 304
    return new Response(noBody ? null : (response.body as ReadableStream | null), { status: response.status, statusText: response.statusText, headers: new Headers([...response.headers]) })
  }
  return Object.assign(pinned as typeof fetch, { close: () => agent.close(), dispatcher: agent })
}

const hmac = (code: string, text: string) => createHmac('sha256', code).update(text, 'utf8').digest('base64url')

/** A fresh pairing code: 16 random bytes, base64url, as the daemon expects. */
export function newPairCode(): string {
  let code = randomBytes(16).toString('base64url')
  // A code starting with `-` reads as an option in `cotta connect --pair <code>` (one in 64 would): draw another.
  while (code.startsWith('-')) code = randomBytes(16).toString('base64url')
  if (!DIRECT_PAIR_CODE_PATTERN.test(code)) throw new Error('bad pairing code')
  return code
}

/** What the user runs on the machine: the install command with the connection, or just `cotta connect`. */
export function directCommands(input: { version: string; host: string; port: number; code: string }): { installCommand: string; connectCommand: string } {
  const args = `--connect ${input.host} --port ${input.port} --pair ${input.code}`
  const url = `https://github.com/imleon/cotta/releases/download/v${input.version}/install.sh`
  return {
    installCommand: `curl -fsSL ${url} | sh -s -- --version ${input.version} ${args}`,
    connectCommand: `cotta connect --listen ${input.host} --port ${input.port} --pair ${input.code}`,
  }
}

/** Pairing with the code: the client's proof out, the daemon's proof checked, both bound to the certificate seen. */
export async function pairDirect(input: {
  host: string
  port: number
  code: string
  identity: ClientIdentity
  clientName: string
}): Promise<{ status: 'paired'; pin: DirectPin; clientId: string; name?: string } | { status: 'not_yet' } | { status: 'refused'; message: string }> {
  let fingerprint: string
  try {
    fingerprint = await peerFingerprint(input.host, input.port)
  } catch {
    return { status: 'not_yet' }
  }
  const nonce = randomBytes(16).toString('base64url')
  const proofInput = { certificateFingerprint: fingerprint, clientPublicKey: input.identity.publicKey, nonce }
  const request = pinnedFetch(fingerprint)
  try {
    const response = await request(`${directOrigin(input.host, input.port)}/api/direct/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: input.identity.publicKey, name: input.clientName, nonce, proof: hmac(input.code, directPairProofText('client', proofInput)) }),
      signal: AbortSignal.timeout(8000),
    })
    // Not the code (yet): the command has not run, or a different code was used. Keep trying until the user acts.
    if (response.status === 401 || response.status === 404 || response.status === 429) return { status: 'not_yet' }
    if (!response.ok) return { status: 'refused', message: `The machine refused pairing (${response.status}).` }
    const parsed = directPairResponseSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success) return { status: 'refused', message: 'The machine answered pairing with something unexpected.' }
    const expected = hmac(input.code, directPairProofText('daemon', { ...proofInput, machinePublicKey: parsed.data.machine.publicKey }))
    if (parsed.data.proof !== expected) return { status: 'refused', message: 'The machine did not prove the pairing code: it is not the one you ran the command on.' }
    return {
      status: 'paired',
      clientId: parsed.data.clientId,
      name: parsed.data.machine.name,
      pin: { certificateFingerprint: fingerprint, machinePublicKey: parsed.data.machine.publicKey, machineFingerprint: parsed.data.machine.fingerprint, machineId: parsed.data.machine.machineId },
    }
  } catch {
    return { status: 'not_yet' }
  } finally {
    void request.close()
  }
}

type Session = { token: string; expiresAtMs: number; daemonUrl: string }

const SESSION_REFRESH_MARGIN_MS = 5 * 60 * 1000
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000]
/** A code is shown for 25 of its 30 minutes, so one the user just copied still works on the machine. */
const CODE_SHOWN_MS = 25 * 60 * 1000
/** Asking where the machine is now, at most this often (each reconnect attempt may ask). */
const LOCATE_INTERVAL_MS = 15_000

export type DirectMachineOptions = {
  saved: () => SavedDirectMachine
  save: (machine: SavedDirectMachine) => void
  identity: () => Promise<ClientIdentity>
  /** The daemon release the install command installs: this app's own version. */
  daemonVersion: string
  /** What messages call the machine; read each time, as its name can change. */
  label: string | (() => string)
  /**
   * Where the machine is now, as its own heartbeat told the user's account (absent when signed out). Asked when it
   * stops answering where it was; the address is only a hint, the pinned certificate still decides.
   */
  locate?: (pin: DirectPin) => Promise<{ host: string; port: number } | null>
  clientName?: string
  now?: () => number
  /** How often, before pairing, the app looks for the machine listening with the code. */
  pairPollMs?: number
  probe?: { intervalMs: number; timeoutMs: number }
  reconnectDelaysMs?: number[]
}

/** The state and connection of one direct machine; the same surface as `MachineConnection` for the directory. */
export class DirectMachineConnection {
  private state: MachineState = { phase: 'checking' }
  private readonly listeners = new Set<(state: MachineState) => void>()
  private session: Session | null = null
  private request: PinnedFetch | null = null
  private requestFingerprint: string | null = null
  private refreshing: Promise<void> | null = null
  private pairTimer: ReturnType<typeof setInterval> | null = null
  private pairing = false
  private reconnectAttempt: number | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private probeTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  private lastLocateAtMs: number | null = null
  private readonly now: () => number

  constructor(private readonly options: DirectMachineOptions) {
    this.now = options.now ?? Date.now
  }

  current(): MachineState {
    return this.state
  }

  subscribe(listener: (state: MachineState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The fetch for this machine's pinned certificate, used by the page proxy as well. */
  transport(): typeof fetch {
    const pin = this.options.saved().pin
    if (!pin) return () => Promise.reject(new Error('not paired'))
    if (!this.request || this.requestFingerprint !== pin.certificateFingerprint) {
      void this.request?.close()
      this.request = pinnedFetch(pin.certificateFingerprint)
      this.requestFingerprint = pin.certificateFingerprint
    }
    return this.request
  }

  /** The pinned connection for WebSockets (terminals); one that connects nowhere until the machine is paired. */
  dispatcher(): Dispatcher {
    if (!this.options.saved().pin) return new Agent({ connect: (_options, callback) => callback(new Error('not paired'), null) })
    this.transport()
    return (this.request as PinnedFetch).dispatcher
  }

  private get label(): string {
    const label = this.options.label
    return typeof label === 'function' ? label() : label
  }

  private set(state: MachineState): void {
    if (this.disposed) return
    this.state = state
    if (state.phase === 'ready') this.startProbe(state.machine.daemonUrl)
    else this.stopProbe()
    if (state.phase === 'awaiting_connect') this.startPairPolling()
    else this.stopPairPolling()
    for (const listener of this.listeners) listener(state)
  }

  refresh(): Promise<void> {
    this.refreshing ??= this.advance().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async advance(): Promise<void> {
    const saved = this.options.saved()
    if (!saved.pin) return this.showCommand(saved)
    const daemonUrl = directOrigin(saved.host, saved.port)
    try {
      await this.ensureSession(saved.pin, daemonUrl)
      this.reconnectAttempt = null
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      this.set({ phase: 'ready', machine: { fingerprint: saved.pin.machineFingerprint, machineId: saved.pin.machineId, daemonUrl } })
    } catch (error) {
      this.session = null
      // Not there any more (or something else is): the machine may have moved; try where it says it is now.
      if (!(error instanceof DirectTrustError) && (await this.relocate(saved))) return this.advance()
      // A changed certificate or identity, or a revoked app, is not a network hiccup: stop and say so.
      if (isCertificateMismatch(error))
        return this.set({
          phase: 'error',
          message: `${this.label} presented a different certificate than when it was paired. If Cotta was reinstalled there, remove this machine and add it again.`,
        })
      if (error instanceof DirectTrustError) return this.set({ phase: 'error', message: `${this.label}: ${error.message}` })
      this.reconnectAttempt ??= 0
      this.scheduleReconnect(`${this.label} could not be reached: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Moves to the address the machine last reported, when it differs from this one; true when it moved. */
  private async relocate(saved: SavedDirectMachine): Promise<boolean> {
    const locate = this.options.locate
    if (!locate || !saved.pin) return false
    if (this.lastLocateAtMs !== null && this.now() - this.lastLocateAtMs < LOCATE_INTERVAL_MS) return false
    this.lastLocateAtMs = this.now()
    const found = await locate(saved.pin).catch(() => null)
    if (!found || this.disposed || (found.host === saved.host && found.port === saved.port)) return false
    this.options.save({ ...this.options.saved(), host: found.host, port: found.port })
    return true
  }

  /** Before pairing: the command with a live code, kept across restarts until it is close to expiring. */
  private showCommand(saved: SavedDirectMachine, fresh = false): void {
    let pending = saved.pending
    if (fresh || !pending || this.now() - pending.createdAtMs > CODE_SHOWN_MS) {
      pending = { code: newPairCode(), createdAtMs: this.now() }
      this.options.save({ ...saved, pending })
    }
    const commands = directCommands({ version: this.options.daemonVersion, host: saved.host, port: saved.port, code: pending.code })
    this.set({ phase: 'awaiting_connect', address: directOrigin(saved.host, saved.port), ...commands, codeExpiresAtMs: pending.createdAtMs + CODE_SHOWN_MS })
  }

  private startPairPolling(): void {
    if (this.pairTimer) return
    const poll = () => void this.tryPair()
    this.pairTimer = setInterval(poll, this.options.pairPollMs ?? 5000)
    poll()
  }

  private stopPairPolling(): void {
    if (this.pairTimer) clearInterval(this.pairTimer)
    this.pairTimer = null
  }

  private async tryPair(): Promise<void> {
    if (this.pairing) return
    const saved = this.options.saved()
    if (!saved.pending || saved.pin) return
    if (this.now() - saved.pending.createdAtMs > CODE_SHOWN_MS) return this.showCommand(saved)
    this.pairing = true
    try {
      const identity = await this.options.identity()
      const result = await pairDirect({ host: saved.host, port: saved.port, code: saved.pending.code, identity, clientName: `Cotta Desktop on ${this.options.clientName ?? hostname()}` })
      if (result.status === 'not_yet' || this.disposed) return
      if (result.status === 'refused') return this.set({ phase: 'error', message: result.message })
      const { pending: _spent, ...rest } = this.options.saved()
      this.options.save({ ...rest, pin: result.pin, ...(result.name ? { name: result.name } : {}) })
      this.set({ phase: 'pairing' })
      await this.refresh()
    } finally {
      this.pairing = false
    }
  }

  private async post<T>(daemonUrl: string, path: string, body: unknown): Promise<{ status: number; body: T }> {
    const response = await this.transport()(`${daemonUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) })
    return { status: response.status, body: (await response.json().catch(() => ({}))) as T }
  }

  private async ensureSession(pin: DirectPin, daemonUrl: string): Promise<Session> {
    if (this.session && this.session.daemonUrl === daemonUrl && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    const identity = await this.options.identity()
    const challenge = await this.post<{ nonce?: string; machine?: { fingerprint: string; publicKey: string } }>(daemonUrl, '/api/clients/challenge', { clientId: identity.clientId })
    if (challenge.status === 403) throw new DirectTrustError('this app is no longer trusted there (it was revoked); remove the machine and add it again')
    if (challenge.status !== 200 || !challenge.body.nonce) throw new Error(`the daemon refused to sign this app in (${challenge.status})`)
    if (challenge.body.machine?.publicKey !== pin.machinePublicKey) throw new DirectTrustError('the daemon there has a different identity than when it was paired; remove the machine and add it again')
    const signed = await this.post<{ token?: string; expiresAtMs?: number }>(daemonUrl, '/api/clients/session', {
      clientId: identity.clientId,
      nonce: challenge.body.nonce,
      signature: identity.sign(clientAuthMessageText(pin.machineFingerprint, identity.clientId, challenge.body.nonce)),
    })
    if (signed.status !== 200 || !signed.body.token || !signed.body.expiresAtMs) throw new Error(`signing in to the daemon failed (${signed.status})`)
    this.session = { token: signed.body.token, expiresAtMs: signed.body.expiresAtMs, daemonUrl }
    return this.session
  }

  private startProbe(daemonUrl: string): void {
    const probe = this.options.probe
    if (!probe || this.probeTimer) return
    let inFlight = false
    this.probeTimer = setInterval(async () => {
      if (inFlight) return
      inFlight = true
      try {
        const response = await this.transport()(`${daemonUrl}/api/health`, { signal: AbortSignal.timeout(probe.timeoutMs) })
        if (!response.ok) throw new Error(`status ${response.status}`)
      } catch (error) {
        if (this.state.phase !== 'ready') return
        if (isCertificateMismatch(error)) {
          // Signing in again meets the same certificate and stops with the explanation.
          this.session = null
          void this.refresh()
        } else this.connectionLost(`${this.label} stopped answering.`)
      } finally {
        inFlight = false
      }
    }, probe.intervalMs)
  }

  private stopProbe(): void {
    if (this.probeTimer) clearInterval(this.probeTimer)
    this.probeTimer = null
  }

  connectionLost(message: string): void {
    if (this.state.phase !== 'ready' && this.state.phase !== 'reconnecting') return
    this.session = null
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

  async act(action: MachineAction): Promise<void> {
    if (action === 'retry') {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      return this.refresh()
    }
    if (action === 'new_code') {
      const saved = this.options.saved()
      if (!saved.pin) this.showCommand(saved, true)
    }
  }

  async sessionFor(stale?: string): Promise<Session | null> {
    if (this.session && this.session.token !== stale && this.session.expiresAtMs - this.now() > SESSION_REFRESH_MARGIN_MS) return this.session
    if (this.session?.token === stale) this.session = null
    await this.refresh()
    return this.state.phase === 'ready' ? this.session : null
  }

  dispose(): void {
    this.stopProbe()
    this.stopPairPolling()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    void this.request?.close()
    this.disposed = true
  }
}
