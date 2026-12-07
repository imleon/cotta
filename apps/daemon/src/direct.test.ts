import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import { createRequire } from 'node:module'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { connect } from 'node:tls'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { ClientAuthenticator } from './client-auth.js'
import { createCottaDatabase } from './database.js'
import {
  currentInterfaceAddress,
  DirectListener,
  directGuard,
  interfaceFor,
  loadOrCreateDirectCertificate,
  readDirectConfig,
  readDirectStatus,
  resolveAddress,
  writeDirectConfig,
} from './direct-listener.js'
import { clientKey, signChallenge, testCloud } from './grant-test-helpers.js'
import { createApp } from './index.js'
import { rawPublicKey } from './machine-identity.js'
import { certificateFingerprint, createSelfSignedCertificate } from './self-signed-certificate.js'
import { SqliteSettingsStore } from './settings-store.js'

const roots: string[] = []
const databases: DatabaseSync[] = []
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const db of databases.splice(0)) db.close()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-direct-'))
  roots.push(root)
  return root
}

async function database(): Promise<DatabaseSync> {
  const db = createCottaDatabase(join(await tempDir(), 'cotta.sqlite'))
  databases.push(db)
  return db
}

const machine = { machineId: 'm_test', publicKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey), fingerprint: 'SHA256:machine' }

describe('direct listener guard', () => {
  async function app() {
    const cloud = testCloud()
    const authenticator = new ClientAuthenticator(() => cloud.trust, machine)
    const created = createApp({
      transcriptIndex: {
        getSession: () => null,
        getProject: () => null,
        listProjectsPage: () => ({ items: [], hasMore: false, nextKey: null }),
        listProjectSessionsPage: () => ({ items: [], hasMore: false, nextKey: null, defaultSessionId: null }),
      },
      timelineVersionReader: () => 'timeline',
      clientAuthenticator: authenticator,
    })
    const token = () => {
      const client = clientKey()
      const challenge = authenticator.challenge(client.clientId)
      if (!('nonce' in challenge)) throw new Error(challenge.refusal)
      const session = authenticator.openSession({
        clientId: client.clientId,
        nonce: challenge.nonce,
        signature: signChallenge(client, machine.fingerprint, challenge.nonce),
        grant: cloud.grant(client),
      })
      if (!('token' in session)) throw new Error(session.refusal)
      return session.token
    }
    return { app: created, token }
  }
  const direct = { direct: true }

  it('serves only health and the session handshake without a token', async () => {
    const { app: created } = await app()
    for (const path of ['/', '/api/v2/auth/session', '/api/v2/projects', '/api/v2/machine/settings']) {
      expect((await created.request(path, {}, direct)).status, path).toBe(401)
    }
    expect((await created.request('/api/v2/machine/health', {}, direct)).status).toBe(200)
    expect((await created.request('/api/v2/auth/challenge', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }, direct)).status).toBe(400)
  })

  it("lets an account app's token through on the direct listener", async () => {
    const { app: created, token } = await app()
    const response = await created.request('/api/v2/projects', { headers: { Authorization: `Bearer ${token()}` } }, direct)
    expect(response.status).toBe(200)
  })

  it('denies everything but the public paths when the app has no client authentication', async () => {
    const guarded = new Hono()
    guarded.use('*', directGuard({ check: () => ({ failure: 'session_expired' as const }) }))
    guarded.get('/api/projects', (c) => c.text('projects'))
    expect((await guarded.request('/api/projects', {}, direct)).status).toBe(401)
    expect((await guarded.request('/api/projects')).status).toBe(200)
  })
})

describe('interfaces', () => {
  const interfaces = (address: string | null) => () => ({
    lo0: [{ address: '127.0.0.1', family: 'IPv4' as const, internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: '127.0.0.1/8' }],
    tailscale0: address ? [{ address, family: 'IPv4' as const, internal: false, netmask: '255.255.255.255', mac: '00:00:00:00:00:00', cidr: `${address}/32` }] : [],
  })

  it('finds the interface that holds an address, and follows its current address', async () => {
    expect(await resolveAddress('100.84.24.84')).toEqual(['100.84.24.84'])
    expect(await resolveAddress('tw', async () => [{ address: '100.84.24.84' }])).toEqual(['100.84.24.84'])
    expect(interfaceFor(['100.84.24.84'], interfaces('100.84.24.84'))).toEqual({ name: 'tailscale0', family: 'IPv4', address: '100.84.24.84' })
    expect(interfaceFor(['10.0.0.9'], interfaces('100.84.24.84'))).toBeNull()
    expect(currentInterfaceAddress({ interface: 'tailscale0', family: 'IPv4' }, interfaces('100.99.1.2'))).toBe('100.99.1.2')
    expect(currentInterfaceAddress({ interface: 'tailscale0', family: 'IPv4' }, interfaces(null))).toBeNull()
  })
})

describe('DirectListener', () => {
  async function freePort(): Promise<number> {
    return new Promise((resolve) => {
      const probe = createServer()
      probe.listen(0, '127.0.0.1', () => {
        const port = (probe.address() as AddressInfo).port
        probe.close(() => resolve(port))
      })
    })
  }

  function getOverTls(port: number, path: string): Promise<{ status: number; fingerprint: string }> {
    return new Promise((resolve, reject) => {
      const request = httpsRequest({ host: '127.0.0.1', port, path, rejectUnauthorized: false }, (response) => {
        const fingerprint = certificateFingerprint((response.socket as import('node:tls').TLSSocket).getPeerCertificate().raw)
        response.resume()
        resolve({ status: response.statusCode ?? 0, fingerprint })
      })
      request.on('error', reject)
      request.end()
    })
  }

  it("closes promptly while a client holds an event stream open (it would otherwise hold the daemon's shutdown)", async () => {
    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const certificate = createSelfSignedCertificate()
    const app = new Hono()
    app.get(
      '/events',
      () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(': open\n\n')) }), { headers: { 'Content-Type': 'text/event-stream' } }),
    )
    const listener = new DirectListener({
      app,
      settings,
      certificate: () => certificate,
      interfaces: () => ({ lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: '127.0.0.1/8' }] }),
      log: () => {},
      loopbackHost: null,
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { port, listeners: [{ interface: 'lo0', family: 'IPv4', address: '127.0.0.1', addedAtMs: 1 }] })
    await listener.reconcile()
    await new Promise<void>((resolve, reject) => {
      const outgoing = httpsRequest({ host: '127.0.0.1', port, path: '/events', rejectUnauthorized: false }, (incoming) => incoming.once('data', () => resolve()))
      outgoing.on('error', () => {})
      outgoing.once('error', reject)
      outgoing.end()
    })
    const started = Date.now()
    await listener.close()
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('listens with TLS on each interface address, marks its requests direct, and stops when an interface loses its address or is removed', async () => {
    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const certificate = createSelfSignedCertificate()
    const app = new Hono()
    app.get('/where', (c) => c.text((c.env as { direct?: boolean }).direct ? 'direct' : 'local'))
    let address: string | null = '127.0.0.1'
    let changes = 0
    const listener = new DirectListener({
      onChange: () => {
        changes += 1
      },
      app,
      settings,
      certificate: () => certificate,
      interfaces: () => ({ lo0: address ? [{ address, family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: `${address}/8` }] : [] }),
      log: () => {},
      loopbackHost: null,
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { port, listeners: [{ interface: 'lo0', family: 'IPv4', address: '127.0.0.1', addedAtMs: 1 }] })

    await listener.reconcile()
    expect(listener.current()).toEqual([{ url: `https://127.0.0.1:${port}`, certificateFingerprint: certificate.fingerprint, interface: 'lo0', addedAtMs: 1 }])
    expect(readDirectStatus(settings)?.listeners).toEqual([{ interface: 'lo0', url: `https://127.0.0.1:${port}`, error: null, addedAtMs: 1 }])
    expect(await getOverTls(port, '/where')).toEqual({ status: 200, fingerprint: certificate.fingerprint })
    const body = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => socket.write('GET /where HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'))
      let text = ''
      socket.on('data', (chunk) => (text += chunk))
      socket.on('end', () => resolve(text))
      socket.on('error', reject)
    })
    expect(body).toContain('direct')

    address = null
    await listener.reconcile()
    expect(listener.current()).toEqual([])
    expect(readDirectStatus(settings)?.listeners).toEqual([{ interface: 'lo0', url: null, error: 'interface_has_no_address', addedAtMs: 1 }])

    address = '127.0.0.1'
    await listener.reconcile()
    expect(listener.current()[0]?.url).toBe(`https://127.0.0.1:${port}`)

    // The account asks for it gone: a request older than the listener leaves it, a newer one takes it away.
    expect(listener.removeListeners([{ interface: 'lo0', requestedAtMs: 0 }])).toEqual([])
    expect(listener.removeListeners([{ interface: 'lo0', requestedAtMs: 1 }])).toEqual(['lo0'])
    await listener.reconcile()
    expect(listener.current()).toEqual([])
    expect(readDirectConfig(settings).listeners).toEqual([])
    // Listening, paused, listening again, removed: each told at once (the heartbeat reports it without waiting).
    expect(changes).toBe(4)
  })

  it('always listens on loopback, choosing a port once and keeping it, and reads a configuration from before several interfaces', async () => {
    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const certificate = createSelfSignedCertificate()
    const listener = new DirectListener({ app: new Hono(), settings, certificate: () => certificate, interfaces: () => ({}), log: () => {} })
    closers.push(() => listener.close())

    await listener.reconcile()
    const port = readDirectConfig(settings).port
    expect(port).toBeGreaterThan(0)
    expect(listener.loopbackUrl()).toBe(`https://127.0.0.1:${port}`)
    expect(listener.current()).toEqual([])
    expect(readDirectStatus(settings)?.listeners).toEqual([{ interface: null, url: `https://127.0.0.1:${port}`, error: null, addedAtMs: null }])
    expect((await getOverTls(port ?? 0, '/')).fingerprint).toBe(certificate.fingerprint)

    settings.setMany('direct', { port: undefined, listeners: undefined, enabled: true, address: 'tw.local', interface: 'tailscale0', family: 'IPv4' })
    settings.setMany('direct', { port: 4443 })
    expect(readDirectConfig(settings)).toEqual({ port: 4443, listeners: [{ interface: 'tailscale0', family: 'IPv4', address: 'tw.local', addedAtMs: 0 }] })
  })

  it("moves a port it chose when another program holds it (another user's Cotta), and keeps one the user chose", async () => {
    // Another program on loopback, at the port this Cotta chose earlier.
    const other = createServer()
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    closers.push(() => new Promise<void>((resolve) => other.close(() => resolve())))
    const taken = (other.address() as AddressInfo).port

    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const certificate = createSelfSignedCertificate()
    const logs: string[] = []
    writeDirectConfig(settings, { port: taken, listeners: [] })
    const listener = new DirectListener({ app: new Hono(), settings, certificate: () => certificate, interfaces: () => ({}), log: (line) => logs.push(line) })
    closers.push(() => listener.close())
    await listener.reconcile()
    const moved = readDirectConfig(settings).port
    expect(moved).not.toBe(taken)
    expect(listener.loopbackUrl()).toBe(`https://127.0.0.1:${moved}`)
    expect(logs.some((line) => line.includes(`port ${taken} is in use`))).toBe(true)

    const fixedDb = await database()
    const fixedSettings = new SqliteSettingsStore(fixedDb)
    writeDirectConfig(fixedSettings, { port: taken, portFixed: true, listeners: [] })
    const fixed = new DirectListener({ app: new Hono(), settings: fixedSettings, certificate: () => certificate, interfaces: () => ({}), log: () => {} })
    closers.push(() => fixed.close())
    await fixed.reconcile()
    expect(readDirectConfig(fixedSettings)).toEqual({ port: taken, portFixed: true, listeners: [] })
    expect(readDirectStatus(fixedSettings)?.listeners[0]?.error).toBe('port_in_use')
  })

  it('opens a session over TLS end to end: the app signs the challenge for the machine it pinned', async () => {
    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const cloud = testCloud()
    const authenticator = new ClientAuthenticator(() => cloud.trust, machine)
    const certificate = createSelfSignedCertificate()
    const app = new Hono()
    app.use('*', directGuard(authenticator))
    authenticator.registerRoutes(app)
    app.get('/api/v2/projects', (c) => c.json({ items: [] }))
    const listener = new DirectListener({
      app,
      settings,
      certificate: () => certificate,
      interfaces: () => ({ lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: '127.0.0.1/8' }] }),
      log: () => {},
      loopbackHost: null,
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { port, listeners: [{ interface: 'lo0', family: 'IPv4', address: '127.0.0.1', addedAtMs: 1 }] })
    await listener.reconcile()

    const call = (method: string, path: string, body?: unknown, token?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = httpsRequest(
          { host: '127.0.0.1', port, path, method, rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } },
          (incoming) => {
            let text = ''
            incoming.on('data', (chunk) => (text += chunk))
            incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body: text }))
          },
        )
        outgoing.on('error', reject)
        outgoing.end(body === undefined ? undefined : JSON.stringify(body))
      })
    expect((await getOverTls(port, '/')).fingerprint).toBe(certificate.fingerprint)
    const client = clientKey()
    const challenge = JSON.parse((await call('POST', '/api/v2/auth/challenge', { clientId: client.clientId })).body) as { nonce: string; machine: { fingerprint: string } }
    expect(challenge.machine.fingerprint).toBe(machine.fingerprint)
    const session = await call('POST', '/api/v2/auth/session', {
      clientId: client.clientId,
      nonce: challenge.nonce,
      signature: signChallenge(client, challenge.machine.fingerprint, challenge.nonce),
      grant: cloud.grant(client),
    })
    expect(session.status).toBe(200)
    const { token } = JSON.parse(session.body) as { token: string }
    expect((await call('GET', '/api/v2/projects', undefined, token)).status).toBe(200)
    expect((await call('GET', '/api/v2/projects')).status).toBe(401)
  })
})

describe('direct certificate', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })
  const tempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cotta-cert-'))
    dirs.push(dir)
    return dir
  }

  it('is made once and kept', async () => {
    const dir = await tempDir()
    const first = loadOrCreateDirectCertificate(dir)
    expect(loadOrCreateDirectCertificate(dir).fingerprint).toBe(first.fingerprint)
  })

  it('is made again when a process died between writing the key and the certificate', async () => {
    const dir = await tempDir()
    writeFileSync(join(dir, 'direct-tls.key'), 'half-written', { mode: 0o600 })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'direct-tls.key'), old, old)
    const made = loadOrCreateDirectCertificate(dir)
    expect(made.keyPem).toContain('PRIVATE KEY')
    expect(loadOrCreateDirectCertificate(dir).fingerprint).toBe(made.fingerprint)
  })

  it('comes out the same for processes that make it at once (the daemon and cotta connect)', async () => {
    const dir = await tempDir()
    const loader = createRequire(import.meta.url).resolve('tsx')
    const script = `import { loadOrCreateDirectCertificate } from ${JSON.stringify(new URL('./direct-listener.ts', import.meta.url).href)}; process.stdout.write(loadOrCreateDirectCertificate(${JSON.stringify(dir)}).fingerprint)`
    const run = () =>
      promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '-e', script], {
        env: { ...process.env, TSX_TSCONFIG_PATH: new URL('../tsconfig.dev.json', import.meta.url).pathname },
      })
    const results = await Promise.all([run(), run(), run(), run()])
    const fingerprints = new Set(results.map(({ stdout }) => stdout))
    expect(fingerprints.size).toBe(1)
    expect(loadOrCreateDirectCertificate(dir).fingerprint).toBe([...fingerprints][0])
  }, 30_000)
})
