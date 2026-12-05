import { execFile } from 'node:child_process'
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'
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
import { ClientAuthenticator, clientAuthMessage } from './client-auth.js'
import { createCottaDatabase } from './database.js'
import { currentInterfaceAddress, DirectListener, directGuard, interfaceFor, loadOrCreateDirectCertificate, readDirectStatus, resolveAddress, writeDirectConfig } from './direct-listener.js'
import { DIRECT_PAIR_CODE_TTL_MS, DirectPairError, DirectPairing, directPairProofs, registerDirectPairRoute } from './direct-pairing.js'
import { createApp } from './index.js'
import { keyId, rawPublicKey } from './machine-identity.js'
import { certificateFingerprint, createSelfSignedCertificate } from './self-signed-certificate.js'
import { SqliteSettingsStore } from './settings-store.js'
import { TrustedClientStore } from './trusted-clients.js'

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

function clientKey(): { privateKey: KeyObject; publicKey: string; clientId: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = rawPublicKey(publicKey)
  return { privateKey, publicKey: raw, clientId: keyId(raw) }
}

const newCode = () => randomBytes(16).toString('base64url')
const machine = { machineId: 'm_test', publicKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey), fingerprint: 'SHA256:machine' }

/** What a client sends, having seen `certificateFingerprint`, and the daemon proof it then expects. */
function pairRequest(code: string, certificateFingerprint: string, client = clientKey()) {
  const nonce = randomBytes(16).toString('base64url')
  const proofs = directPairProofs(code, { certificateFingerprint, clientPublicKey: client.publicKey, nonce, machinePublicKey: machine.publicKey })
  return { client, request: { publicKey: client.publicKey, name: 'Test Mac', nonce, proof: proofs.client }, expectedDaemonProof: proofs.daemon }
}

describe('direct pairing', () => {
  const certificate = `sha256:${'a'.repeat(64)}`

  it('trusts the client that proves the code for this certificate, and proves the code back', async () => {
    const db = await database()
    const pairing = new DirectPairing(db, new TrustedClientStore(db))
    const code = newCode()
    pairing.addCode(code)
    const { client, request, expectedDaemonProof } = pairRequest(code, certificate)

    const response = pairing.pair(request, { certificateFingerprint: certificate, machine })

    expect(response).toEqual({ clientId: client.clientId, machine, proof: expectedDaemonProof })
    expect(new TrustedClientStore(db).activeClient(client.clientId)?.name).toBe('Test Mac')
    expect(pairing.pendingCount()).toBe(0)
  })

  it('leaves the key untrusted when spending its code fails (both happen, or neither)', async () => {
    const db = await database()
    const pairing = new DirectPairing(db, new TrustedClientStore(db))
    const code = newCode()
    pairing.addCode(code)
    const { client, request } = pairRequest(code, certificate)
    db.exec(`CREATE TEMP TRIGGER fail_spend BEFORE UPDATE ON direct_pair_codes BEGIN SELECT RAISE(ABORT, 'disk full'); END`)

    expect(() => pairing.pair(request, { certificateFingerprint: certificate, machine })).toThrow('disk full')
    expect(new TrustedClientStore(db).activeClient(client.clientId)).toBeNull()
    expect(pairing.pendingCount()).toBe(1)
  })

  it('refuses a client that saw another certificate (a machine in the middle), a spent code, and an expired one', async () => {
    const db = await database()
    let now = 1_000_000
    const pairing = new DirectPairing(db, new TrustedClientStore(db, () => now), () => now)
    const code = newCode()
    pairing.addCode(code)

    expect(() => pairing.pair(pairRequest(code, `sha256:${'b'.repeat(64)}`).request, { certificateFingerprint: certificate, machine })).toThrow(DirectPairError)
    pairing.pair(pairRequest(code, certificate).request, { certificateFingerprint: certificate, machine })
    expect(() => pairing.pair(pairRequest(code, certificate).request, { certificateFingerprint: certificate, machine })).toThrow('pairing_failed')

    const later = newCode()
    pairing.addCode(later)
    now += DIRECT_PAIR_CODE_TTL_MS + 1
    expect(() => pairing.pair(pairRequest(later, certificate).request, { certificateFingerprint: certificate, machine })).toThrow('pairing_failed')
  })

  it('rejects malformed codes and slows down guessing', async () => {
    const db = await database()
    const pairing = new DirectPairing(db, new TrustedClientStore(db))
    expect(() => pairing.addCode('short')).toThrow('invalid_pair_code')
    pairing.addCode(newCode())
    for (let attempt = 0; attempt < 30; attempt++) {
      expect(() => pairing.pair(pairRequest(newCode(), certificate).request, { certificateFingerprint: certificate, machine })).toThrow('pairing_failed')
    }
    expect(() => pairing.pair(pairRequest(newCode(), certificate).request, { certificateFingerprint: certificate, machine })).toThrow('too_many_attempts')
  })
})

describe('direct listener guard', () => {
  async function app() {
    const db = await database()
    const clients = new TrustedClientStore(db)
    const authenticator = new ClientAuthenticator(clients, machine)
    const pairing = new DirectPairing(db, clients)
    const created = createApp({
      transcriptIndex: {
        getSession: () => null,
        getProject: () => null,
        listProjectsPage: () => ({ items: [], hasMore: false, nextKey: null }),
        listProjectSessionsPage: () => ({ items: [], hasMore: false, nextKey: null, defaultSessionId: null }),
      },
      timelineVersionReader: () => 'timeline',
      clientAuthenticator: authenticator,
      direct: { pairing, certificateFingerprint: () => `sha256:${'c'.repeat(64)}`, machine: () => machine },
    })
    const token = () => {
      const client = clientKey()
      clients.approveKey({ publicKey: client.publicKey, name: 'Test Mac' })
      const challenge = authenticator.challenge(client.clientId)!
      return authenticator.openSession({
        clientId: client.clientId,
        nonce: challenge.nonce,
        signature: sign(null, clientAuthMessage(machine.fingerprint, client.clientId, challenge.nonce), client.privateKey).toString('base64url'),
      })!.token
    }
    return { app: created, token, pairing }
  }
  const direct = { direct: true }

  it('serves only health, pairing and the challenge without a token', async () => {
    const { app: created } = await app()
    for (const path of ['/', '/api/v2/auth/session', '/api/v2/projects', '/api/v2/machine/settings']) {
      expect((await created.request(path, {}, direct)).status, path).toBe(401)
    }
    expect((await created.request('/api/v2/machine/health', {}, direct)).status).toBe(200)
    expect((await created.request('/api/v2/auth/challenge', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }, direct)).status).toBe(400)
  })

  it("lets a trusted client's token through on the direct listener", async () => {
    const { app: created, token } = await app()
    const response = await created.request('/api/v2/projects', { headers: { Authorization: `Bearer ${token()}` } }, direct)
    expect(response.status).toBe(200)
  })

  it('answers pairing only on the direct listener', async () => {
    const { app: created, pairing } = await app()
    const code = newCode()
    pairing.addCode(code)
    const { request } = pairRequest(code, `sha256:${'c'.repeat(64)}`)
    const init = { method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' } }
    expect((await created.request('/api/v2/auth/direct/pair', init)).status).toBe(404)
    expect((await created.request('/api/v2/auth/direct/pair', init, direct)).status).toBe(200)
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
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { enabled: true, address: '127.0.0.1', interface: 'lo0', family: 'IPv4', port })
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

  it('listens with TLS on the interface address, marks its requests direct, and stops when the interface loses its address or it is turned off', async () => {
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
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { enabled: true, address: '127.0.0.1', interface: 'lo0', family: 'IPv4', port })

    await listener.reconcile()
    expect(listener.current()).toEqual({ url: `https://127.0.0.1:${port}`, certificateFingerprint: certificate.fingerprint, interface: 'lo0' })
    expect(readDirectStatus(settings)).toMatchObject({ url: `https://127.0.0.1:${port}`, error: null })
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
    expect(listener.current()).toBeNull()
    expect(readDirectStatus(settings)).toMatchObject({ url: null, error: 'interface_has_no_address' })

    address = '127.0.0.1'
    await listener.reconcile()
    expect(listener.current()?.url).toBe(`https://127.0.0.1:${port}`)

    writeDirectConfig(settings, null)
    await listener.reconcile()
    expect(listener.current()).toBeNull()
    expect(readDirectStatus(settings)).toMatchObject({ url: null, error: null })
    // Listening, paused, listening again, off: each told at once (the heartbeat reports it without waiting).
    expect(changes).toBe(4)
  })

  it('pairs over TLS end to end: the client pins what it saw, the daemon trusts the client', async () => {
    const db = await database()
    const settings = new SqliteSettingsStore(db)
    const clients = new TrustedClientStore(db)
    const pairing = new DirectPairing(db, clients)
    const certificate = createSelfSignedCertificate()
    const app = new Hono()
    registerDirectPairRoute(app, { pairing, certificateFingerprint: () => certificate.fingerprint, machine: () => machine, isDirect: (c) => (c.env as { direct?: boolean }).direct === true })
    const listener = new DirectListener({
      app,
      settings,
      certificate: () => certificate,
      interfaces: () => ({ lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: '127.0.0.1/8' }] }),
      log: () => {},
    })
    closers.push(() => listener.close())
    const port = await freePort()
    writeDirectConfig(settings, { enabled: true, address: '127.0.0.1', interface: 'lo0', family: 'IPv4', port })
    await listener.reconcile()
    const code = newCode()
    pairing.addCode(code)

    const seen = (await getOverTls(port, '/')).fingerprint
    const { client, request, expectedDaemonProof } = pairRequest(code, seen)
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const outgoing = httpsRequest(
        { host: '127.0.0.1', port, path: '/api/v2/auth/direct/pair', method: 'POST', rejectUnauthorized: false, headers: { 'Content-Type': 'application/json' } },
        (incoming) => {
          let body = ''
          incoming.on('data', (chunk) => (body += chunk))
          incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, body }))
        },
      )
      outgoing.on('error', reject)
      outgoing.end(JSON.stringify(request))
    })

    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ clientId: client.clientId, machine, proof: expectedDaemonProof })
    expect(clients.activeClient(client.clientId)).not.toBeNull()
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
