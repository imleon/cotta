import { X509Certificate } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { isIP } from 'node:net'
import { type NetworkInterfaceInfo, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import type { Context, Hono, Next } from 'hono'
import { z } from 'zod'
import { checkAuthorization, unauthorized } from './auth.js'
import type { ClientAuthenticator } from './client-auth.js'
import { identityDir } from './machine-identity.js'
import { certificateFingerprint, createSelfSignedCertificate } from './self-signed-certificate.js'

/**
 * Direct connections: TLS listeners for the account's apps, always on loopback (`127.0.0.1`, for the app on this Mac)
 * and on the network interfaces added with `cotta connect --listen`, all on one port with one certificate (apps pin
 * it by fingerprint, whatever address they use). Each interface is followed by name: when its address changes, its
 * listener moves. They serve only what the account's apps need (see `directGuard`).
 */

export const DIRECT_SETTINGS_SCOPE = 'direct'
const DIRECT_STATUS_SCOPE = 'direct-status'
export const DEFAULT_DIRECT_PORT = 3443
const RECONCILE_INTERVAL_MS = 10_000
export const LOOPBACK_HOST = '127.0.0.1'

const listenerSchema = z.object({
  interface: z.string().min(1),
  family: z.enum(['IPv4', 'IPv6']),
  /** What the user listened on, as typed (an IP or a host name); shown back to them. */
  address: z.string().min(1),
  /** When it was added: a removal the account asked for earlier does not take it away. */
  addedAtMs: z.number().int().nonnegative(),
})
export type DirectListenerConfig = z.infer<typeof listenerSchema>

/**
 * The shared port (null until first chosen) and the interfaces listened on besides loopback. `portFixed`: the user chose
 * the port (`--port`); otherwise Cotta chose it, and moves it when another program (another user's Cotta on the same
 * host, say) holds it.
 */
export type DirectConfig = { port: number | null; portFixed?: true; listeners: DirectListenerConfig[] }

const legacyConfigSchema = z.object({
  enabled: z.literal(true),
  address: z.string().min(1),
  interface: z.string().min(1),
  family: z.enum(['IPv4', 'IPv6']),
  port: z.number().int().min(1).max(65535),
})

const listenerStatusSchema = z.object({ interface: z.string().nullable(), url: z.string().nullable(), error: z.string().nullable(), addedAtMs: z.number().nullable() })
const statusSchema = z.object({ listeners: z.array(listenerStatusSchema), updatedAtMs: z.number() })
/** Where each listener is, as the running server last reported: `interface` null is loopback. */
export type DirectStatus = z.infer<typeof statusSchema>

type SettingsStore = { getAll(scope?: string): Record<string, unknown>; setMany(scope: string, settings: Record<string, unknown>): void }
type Interfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>

/**
 * The listening configuration. A machine set up before multi-interface listening has its one interface (and port)
 * read as the first listener, so updating it over that very connection does not cut it off.
 */
export function readDirectConfig(settings: SettingsStore): DirectConfig {
  const stored = settings.getAll(DIRECT_SETTINGS_SCOPE)
  const port = z.number().int().min(1).max(65535).safeParse(stored.port)
  const listeners = z.array(listenerSchema).safeParse(stored.listeners)
  const fixed = port.success && stored.portFixed === true ? { portFixed: true as const } : {}
  if (listeners.success) return { port: port.success ? port.data : null, ...fixed, listeners: listeners.data }
  const legacy = legacyConfigSchema.safeParse(stored)
  if (legacy.success) return { port: legacy.data.port, listeners: [{ interface: legacy.data.interface, family: legacy.data.family, address: legacy.data.address, addedAtMs: 0 }] }
  return { port: port.success ? port.data : null, listeners: [] }
}

export function writeDirectConfig(settings: SettingsStore, config: DirectConfig): void {
  settings.setMany(DIRECT_SETTINGS_SCOPE, {
    port: config.port ?? undefined,
    portFixed: config.portFixed ?? undefined,
    listeners: config.listeners,
    enabled: undefined,
    address: undefined,
    interface: undefined,
    family: undefined,
  })
}

/**
 * Adds (or renews) a listener on an interface; renewing makes it newer than any removal asked for before. `port` moves
 * the shared port: `fixed` when the user chose it.
 */
export function addDirectListener(settings: SettingsStore, listener: DirectListenerConfig, port?: { port: number; fixed: boolean }): DirectConfig {
  const config = readDirectConfig(settings)
  const fixed = port ? port.fixed : config.portFixed
  const next: DirectConfig = {
    port: port?.port ?? config.port,
    ...(fixed ? { portFixed: true as const } : {}),
    listeners: [...config.listeners.filter((existing) => !(existing.interface === listener.interface && existing.family === listener.family)), listener],
  }
  writeDirectConfig(settings, next)
  return next
}

/** Removes the listeners `remove` picks; returns those removed. */
export function removeDirectListeners(settings: SettingsStore, remove: (listener: DirectListenerConfig) => boolean): DirectListenerConfig[] {
  const config = readDirectConfig(settings)
  const removed = config.listeners.filter(remove)
  if (removed.length) writeDirectConfig(settings, { ...config, listeners: config.listeners.filter((listener) => !remove(listener)) })
  return removed
}

export function readDirectStatus(settings: SettingsStore): DirectStatus | null {
  const parsed = statusSchema.safeParse(settings.getAll(DIRECT_STATUS_SCOPE))
  return parsed.success ? parsed.data : null
}

/** The IPs an address stands for: itself when it is one, otherwise what the name resolves to here. */
export async function resolveAddress(address: string, resolve: (name: string) => Promise<Array<{ address: string }>> = (name) => lookup(name, { all: true })): Promise<string[]> {
  const bare = address.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return [bare]
  try {
    return [...new Set((await resolve(bare)).map((entry) => entry.address))]
  } catch {
    return []
  }
}

/** The interface of this machine that holds one of `ips`; loopback only when asked for by a loopback address. */
export function interfaceFor(ips: readonly string[], interfaces: Interfaces = networkInterfaces): { name: string; family: 'IPv4' | 'IPv6'; address: string } | null {
  for (const [name, infos] of Object.entries(interfaces())) {
    for (const info of infos ?? []) {
      if (ips.includes(info.address) && (info.family === 'IPv4' || info.family === 'IPv6')) return { name, family: info.family, address: info.address }
    }
  }
  return null
}

/** Every address this machine has, for telling the user why theirs is not one of them. */
export function localAddresses(interfaces: Interfaces = networkInterfaces): string[] {
  return Object.values(interfaces())
    .flatMap((infos) => infos ?? [])
    .filter((info) => !info.internal)
    .map((info) => info.address)
}

/** The interface's current address of the family the user connected over (its first one, as the system lists them). */
export function currentInterfaceAddress(config: Pick<DirectListenerConfig, 'interface' | 'family'>, interfaces: Interfaces = networkInterfaces): string | null {
  const infos = interfaces()[config.interface] ?? []
  // A temporary or link-local IPv6 address would change under the client or not route; prefer a stable global one.
  const candidates = infos.filter((info) => info.family === config.family && !(info.family === 'IPv6' && info.address.toLowerCase().startsWith('fe80:')))
  return candidates[0]?.address ?? null
}

export function directUrl(host: string, port: number): string {
  return `https://${host.includes(':') ? `[${host}]` : host}:${port}`
}

/** A key with no certificate older than this was left by a process that died between the two: made again. */
const HALF_WRITTEN_CERTIFICATE_MS = 10_000

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * The listener's certificate: made on first use beside the machine identity, kept so clients can pin it. The daemon and
 * `cotta connect` may make it at once: the key is created exclusively (the first process wins) and the certificate is
 * renamed into place last, so a certificate present means the pair is whole. A key alone is another process between
 * the two steps (it waits a moment) or one that died there (made again).
 */
export function loadOrCreateDirectCertificate(dir = identityDir()): { keyPem: string; certificatePem: string; fingerprint: string } {
  const keyPath = join(dir, 'direct-tls.key')
  const certificatePath = join(dir, 'direct-tls.crt')
  for (let attempt = 0; ; attempt++) {
    if (existsSync(certificatePath) && existsSync(keyPath)) {
      const keyPem = readFileSync(keyPath, 'utf8')
      const certificatePem = readFileSync(certificatePath, 'utf8')
      return { keyPem, certificatePem, fingerprint: certificateFingerprint(new X509Certificate(certificatePem).raw) }
    }
    if (existsSync(keyPath)) {
      let age = 0
      try {
        age = Date.now() - statSync(keyPath).mtimeMs
      } catch {}
      if (age < HALF_WRITTEN_CERTIFICATE_MS && attempt < 200) {
        pause(50)
        continue
      }
      rmSync(keyPath, { force: true })
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const created = createSelfSignedCertificate()
    const keyTemporary = `${keyPath}.${process.pid}.tmp`
    const certificateTemporary = `${certificatePath}.${process.pid}.tmp`
    writeFileSync(keyTemporary, created.keyPem, { mode: 0o600 })
    writeFileSync(certificateTemporary, created.certificatePem, { mode: 0o644 })
    try {
      // link() fails when the key exists: exactly one process gets to publish its pair.
      linkSync(keyTemporary, keyPath)
    } catch (error) {
      rmSync(certificateTemporary, { force: true })
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      continue
    } finally {
      rmSync(keyTemporary, { force: true })
    }
    renameSync(certificateTemporary, certificatePath)
  }
}

type DirectEnv = { direct?: true }

export function isDirectRequest(c: Context): boolean {
  return (c.env as DirectEnv | undefined)?.direct === true
}

/** Paths the direct listener serves before a client holds a token. */
const DIRECT_PUBLIC_PATHS = new Set(['/api/v2/machine/health', '/api/v2/auth/challenge'])

/**
 * On the direct listener everything but the challenge and health needs a session token of an app of the account: no cookie
 * login, no anonymous share or detail pages, no web app. Requests on the local listener pass through untouched.
 */
export function directGuard(clientAuthenticator: Pick<ClientAuthenticator, 'check'>) {
  return async (c: Context, next: Next) => {
    if (!isDirectRequest(c) || DIRECT_PUBLIC_PATHS.has(c.req.path) || (c.req.path === '/api/v2/auth/session' && c.req.method === 'POST')) return next()
    const result = checkAuthorization(clientAuthenticator, c.req.header('Authorization'))
    return result.ok ? next() : unauthorized(c, result.failure)
  }
}

/** Where one listener is, for the heartbeat: the account's other apps reach this machine there. */
export type ListeningAddress = { url: string; certificateFingerprint: string; interface: string; addedAtMs: number }

type Running = { server: Server; host: string; port: number; listener: DirectListenerConfig | null }

const isLoopbackHost = (host: string) => host === LOOPBACK_HOST || host === '::1'

/**
 * Keeps the direct listeners in line with the configuration (`cotta connect`, removals from the account) and with each
 * interface's address, checking every few seconds. Reports where they listen in the `direct-status` settings, which
 * `cotta connect` waits on and `cotta status` shows.
 */
export class DirectListener {
  private readonly running = new Map<string, Running>()
  private timer: NodeJS.Timeout | null = null
  private reconciling: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      app: Pick<Hono, 'fetch'>
      settings: SettingsStore
      certificate: () => { keyPem: string; certificatePem: string; fingerprint: string }
      interfaces?: Interfaces
      intervalMs?: number
      log?: (message: string) => void
      now?: () => number
      /** Where it listens changed (added, moved, paused, removed). */
      onChange?: () => void
      /** Each server it starts, before it listens: for what the app's fetch does not serve (terminal WebSockets). */
      onServer?: (server: Server) => void
      /** Where the loopback listener is; null for none (tests that listen on loopback as an interface). */
      loopbackHost?: string | null
    },
  ) {}

  start(): void {
    this.reconcile()
    this.timer = setInterval(() => this.reconcile(), this.options.intervalMs ?? RECONCILE_INTERVAL_MS)
    this.timer.unref()
  }

  /** Where the account's other apps can reach it now (loopback left out), with the certificate they pin. */
  current(): ListeningAddress[] {
    const fingerprint = this.options.certificate().fingerprint
    return [...this.running.values()].flatMap((entry) =>
      entry.listener ? [{ url: directUrl(entry.host, entry.port), certificateFingerprint: fingerprint, interface: entry.listener.interface, addedAtMs: entry.listener.addedAtMs }] : [],
    )
  }

  /** The loopback listener's URL, for the app on this machine; null while it does not listen. */
  loopbackUrl(): string | null {
    const entry = this.running.get('loopback')
    return entry ? directUrl(entry.host, entry.port) : null
  }

  /**
   * Stops listening on the interfaces the account asked to, each only if added there at or before the request (a later
   * `cotta connect` there stands). Returns the interfaces removed.
   */
  removeListeners(requests: ReadonlyArray<{ interface: string; requestedAtMs: number }>): string[] {
    const removed = removeDirectListeners(this.options.settings, (listener) => requests.some((request) => request.interface === listener.interface && listener.addedAtMs <= request.requestedAtMs))
    if (removed.length) {
      this.log(`Direct connections: stopped listening on ${[...new Set(removed.map((listener) => listener.interface))].join(', ')}, as your Cotta account asked.`)
      void this.reconcile()
    }
    return removed.map((listener) => listener.interface)
  }

  /** Runs one check now (serialized with any running one); resolves when the listeners match the configuration. */
  reconcile(): Promise<void> {
    this.reconciling = this.reconciling.then(() => this.reconcileOnce()).catch((error) => this.log(`Direct connections: ${error instanceof Error ? error.message : String(error)}`))
    return this.reconciling
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.reconciling
    await Promise.all([...this.running.keys()].map((key) => this.stop(key)))
  }

  private log(message: string): void {
    ;(this.options.log ?? console.log)(message)
  }

  private async stop(key: string): Promise<void> {
    const entry = this.running.get(key)
    this.running.delete(key)
    if (!entry) return
    const closed = new Promise<void>((resolve) => entry.server.close(() => resolve()))
    // close() only stops new connections; an App's open event stream would hold it (and a daemon shutdown) forever.
    entry.server.closeAllConnections()
    await closed
  }

  /** Listens on `host:port`; the error code when it cannot. */
  private async listen(key: string, host: string, port: number, listener: DirectListenerConfig | null): Promise<string | null> {
    const certificate = this.options.certificate()
    const app = this.options.app
    const server = createAdaptorServer({
      fetch: (request: Request, env: unknown) => app.fetch(request, { ...(env as object), direct: true }),
      createServer,
      serverOptions: { key: certificate.keyPem, cert: certificate.certificatePem },
    }) as Server
    this.options.onServer?.(server)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'listen_failed'
      return code === 'EADDRINUSE' ? 'port_in_use' : code
    }
    const address = server.address()
    const actual = typeof address === 'object' && address ? address.port : port
    this.running.set(key, { server, host, port: actual, listener })
    this.log(`Direct connections on ${directUrl(host, actual)} (${listener?.interface ?? 'loopback'})`)
    return null
  }

  private async reconcileOnce(): Promise<void> {
    const before = JSON.stringify([this.loopbackUrl(), this.current()])
    let config = readDirectConfig(this.options.settings)
    const loopbackHost = this.options.loopbackHost === undefined ? LOOPBACK_HOST : this.options.loopbackHost
    const statuses: DirectStatus['listeners'] = []

    // Loopback first: it settles the port (the default, or any free one), and keeps it. A port Cotta chose that another
    // program holds now (another user's Cotta on this host, started first) is moved, and every listener with it; one
    // the user chose stays, failing.
    let loopbackError: string | null = null
    const loopback = this.running.get('loopback')
    if (loopbackHost !== null && (config.port === null || !loopback || loopback.port !== config.port)) {
      await this.stop('loopback')
      loopbackError = await this.listen('loopback', loopbackHost, config.port ?? DEFAULT_DIRECT_PORT, null)
      if (loopbackError === 'port_in_use' && !config.portFixed) loopbackError = await this.listen('loopback', loopbackHost, 0, null)
      const chosen = this.running.get('loopback')?.port
      if (chosen && chosen !== config.port) {
        if (config.port !== null) this.log(`Direct connections: port ${config.port} is in use by another program; moved to ${chosen}.`)
        config = { ...config, port: chosen }
        writeDirectConfig(this.options.settings, config)
      }
    }
    if (loopbackHost !== null) statuses.push({ interface: null, url: this.loopbackUrl(), error: loopbackError, addedAtMs: null })
    const port = config.port ?? DEFAULT_DIRECT_PORT

    const wanted = new Map<string, { host: string; listener: DirectListenerConfig }>()
    for (const listener of config.listeners) {
      const key = `${listener.interface}/${listener.family}`
      const host = currentInterfaceAddress(listener, this.options.interfaces)
      if (!host) {
        statuses.push({ interface: listener.interface, url: null, error: 'interface_has_no_address', addedAtMs: listener.addedAtMs })
        continue
      }
      // Loopback always listens; an interface whose address is loopback adds nothing.
      if (loopbackHost !== null && isLoopbackHost(host)) continue
      wanted.set(key, { host, listener })
    }
    for (const [key, entry] of [...this.running]) {
      if (key === 'loopback') continue
      const want = wanted.get(key)
      if (!want || want.host !== entry.host || entry.port !== port) {
        if (!want) this.log(`Direct connections: no longer listening on ${entry.listener?.interface ?? key}.`)
        await this.stop(key)
      } else entry.listener = want.listener
    }
    for (const [key, want] of wanted) {
      const error = this.running.has(key) ? null : await this.listen(key, want.host, port, want.listener)
      if (error) this.log(`Direct connections could not listen on ${directUrl(want.host, port)} (${want.listener.interface}): ${error}`)
      const entry = this.running.get(key)
      statuses.push({ interface: want.listener.interface, url: entry ? directUrl(entry.host, entry.port) : null, error, addedAtMs: want.listener.addedAtMs })
    }

    const previous = readDirectStatus(this.options.settings)
    if (JSON.stringify(previous?.listeners) !== JSON.stringify(statuses)) this.options.settings.setMany(DIRECT_STATUS_SCOPE, { listeners: statuses, updatedAtMs: (this.options.now ?? Date.now)() })
    if (JSON.stringify([this.loopbackUrl(), this.current()]) !== before) this.options.onChange?.()
  }
}
