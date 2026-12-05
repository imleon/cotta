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
 * Direct connections: a second, TLS-only listener on one network interface of this machine, for clients that cannot
 * reach the daemon over SSH. The user picks the interface by the address they connect to; when that interface's
 * address changes, the listener moves to the new one. It serves only what a trusted client needs (see `directGuard`).
 */

export const DIRECT_SETTINGS_SCOPE = 'direct'
const DIRECT_STATUS_SCOPE = 'direct-status'
export const DEFAULT_DIRECT_PORT = 3443
const RECONCILE_INTERVAL_MS = 10_000

const configSchema = z.object({
  enabled: z.literal(true),
  /** What the user connected to, as typed (an IP or a host name); shown back to them. */
  address: z.string().min(1),
  interface: z.string().min(1),
  family: z.enum(['IPv4', 'IPv6']),
  port: z.number().int().min(1).max(65535),
})
export type DirectConfig = z.infer<typeof configSchema>

const statusSchema = z.object({ url: z.string().nullable(), error: z.string().nullable(), updatedAtMs: z.number() })
export type DirectStatus = z.infer<typeof statusSchema>

type SettingsStore = { getAll(scope?: string): Record<string, unknown>; setMany(scope: string, settings: Record<string, unknown>): void }
type Interfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>

export function readDirectConfig(settings: SettingsStore): DirectConfig | null {
  const parsed = configSchema.safeParse(settings.getAll(DIRECT_SETTINGS_SCOPE))
  return parsed.success ? parsed.data : null
}

export function writeDirectConfig(settings: SettingsStore, config: DirectConfig | null): void {
  settings.setMany(DIRECT_SETTINGS_SCOPE, config ?? { enabled: undefined, address: undefined, interface: undefined, family: undefined, port: undefined })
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
export function currentInterfaceAddress(config: Pick<DirectConfig, 'interface' | 'family'>, interfaces: Interfaces = networkInterfaces): string | null {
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
const DIRECT_PUBLIC_PATHS = new Set([
  '/api/health',
  '/api/direct/pair',
  '/api/clients/challenge',
  '/api/clients/session',
  '/api/v2/machine/health',
  '/api/v2/auth/direct/pair',
  '/api/v2/auth/challenge',
])

/**
 * On the direct listener everything but pairing, the challenge and health needs a trusted client's token: no cookie
 * login, no anonymous share or detail pages, no web app. Requests on the local listener pass through untouched.
 */
export function directGuard(clientAuthenticator: Pick<ClientAuthenticator, 'check'>) {
  return async (c: Context, next: Next) => {
    if (!isDirectRequest(c) || DIRECT_PUBLIC_PATHS.has(c.req.path) || (c.req.path === '/api/v2/auth/session' && c.req.method === 'POST')) return next()
    const result = checkAuthorization(clientAuthenticator, c.req.header('Authorization'))
    return result.ok ? next() : unauthorized(c, result.failure)
  }
}

/**
 * Keeps the direct listener in line with the configuration (`cotta connect`, `cotta listen off`) and with the
 * interface's address, checking both every few seconds. Reports where it listens in the `direct-status` settings,
 * which `cotta connect` waits on and the heartbeat reads.
 */
export class DirectListener {
  private server: Server | null = null
  private listening: { host: string; port: number; interface: string } | null = null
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
      /** Where it listens changed (moved, paused, off). */
      onChange?: () => void
      /** Each server it starts, before it listens: for what the app's fetch does not serve (terminal WebSockets). */
      onServer?: (server: Server) => void
    },
  ) {}

  start(): void {
    this.reconcile()
    this.timer = setInterval(() => this.reconcile(), this.options.intervalMs ?? RECONCILE_INTERVAL_MS)
    this.timer.unref()
  }

  /** Where it listens now, with the certificate clients pin; null when off or the interface has no address. */
  current(): { url: string; certificateFingerprint: string; interface: string } | null {
    return this.listening ? { url: directUrl(this.listening.host, this.listening.port), certificateFingerprint: this.options.certificate().fingerprint, interface: this.listening.interface } : null
  }

  /** Runs one check now (serialized with any running one); resolves when the listener matches the configuration. */
  reconcile(): Promise<void> {
    this.reconciling = this.reconciling.then(() => this.reconcileOnce()).catch((error) => this.log(`Direct connections: ${error instanceof Error ? error.message : String(error)}`))
    return this.reconciling
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.reconciling
    await this.stop()
  }

  private log(message: string): void {
    ;(this.options.log ?? console.log)(message)
  }

  private report(url: string | null, error: string | null): void {
    const previous = readDirectStatus(this.options.settings)
    if (previous && previous.url === url && previous.error === error) return
    this.options.settings.setMany(DIRECT_STATUS_SCOPE, { url, error, updatedAtMs: (this.options.now ?? Date.now)() })
    if (previous?.url !== url) this.options.onChange?.()
  }

  private async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.listening = null
    if (!server) return
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    // close() only stops new connections; an App's open event stream would hold it (and a daemon shutdown) forever.
    server.closeAllConnections()
    await closed
  }

  private async reconcileOnce(): Promise<void> {
    const config = readDirectConfig(this.options.settings)
    if (!config) {
      if (this.server) this.log('Direct connections are off.')
      await this.stop()
      this.report(null, null)
      return
    }
    const host = currentInterfaceAddress(config, this.options.interfaces)
    if (!host) {
      if (this.server) this.log(`Direct connections paused: ${config.interface} has no ${config.family} address.`)
      await this.stop()
      this.report(null, 'interface_has_no_address')
      return
    }
    if (this.listening?.host === host && this.listening.port === config.port && this.listening.interface === config.interface) return
    await this.stop()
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
        server.listen(config.port, host, () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'listen_failed'
      this.log(`Direct connections could not listen on ${directUrl(host, config.port)}: ${code}`)
      this.report(null, code === 'EADDRINUSE' ? 'port_in_use' : code)
      return
    }
    this.server = server
    this.listening = { host, port: config.port, interface: config.interface }
    this.log(`Direct connections on ${directUrl(host, config.port)} (${config.interface})`)
    this.report(directUrl(host, config.port), null)
  }
}
