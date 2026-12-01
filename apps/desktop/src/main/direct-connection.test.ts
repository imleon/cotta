import { createHmac, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { clientAuthMessageText, directPairProofText } from '@cotta/shared'
import { afterEach, describe, expect, it } from 'vitest'
import type { MachineState } from '../shared/machines.js'
import { type ClientIdentity, clientIdForKey } from './client-identity.js'
import {
  CertificateMismatchError,
  DirectMachineConnection,
  type DirectMachineOptions,
  directCommands,
  newPairCode,
  pairDirect,
  parseDirectAddress,
  peerFingerprint,
  pinnedFetch,
  type SavedDirectMachine,
} from './direct-connection.js'
import { CERT_A, CERT_B } from './test-certificates.js'

const servers: Server[] = []
const connections: DirectMachineConnection[] = []

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.dispose()
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

function identity(): ClientIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = (publicKey.export({ format: 'jwk' }) as { x: string }).x
  return { publicKey: raw, clientId: clientIdForKey(raw), sign: (message) => sign(null, Buffer.from(message), privateKey).toString('base64url') }
}

const machineKey = generateKeyPairSync('ed25519')
const machine = { machineId: 'm_test', publicKey: (machineKey.publicKey.export({ format: 'jwk' }) as { x: string }).x, fingerprint: 'SHA256:test-machine' }

/**
 * A daemon's direct listener, enough of it: pairing with `codes` (proofs over its own certificate), the client
 * challenge and session, health, and one API. Counts requests, so a test sees whether anything reached it.
 */
async function fakeDaemon(certificate: typeof CERT_A, options: { codes?: string[]; lieAboutProof?: boolean } = {}) {
  const codes = new Set(options.codes ?? [])
  const trusted = new Map<string, string>()
  const challenges = new Map<string, string>()
  const tokens = new Set<string>()
  let requests = 0
  const server = createServer({ key: certificate.keyPem, cert: certificate.certificatePem }, (request, response) => {
    requests += 1
    let text = ''
    request.on('data', (chunk) => (text += chunk))
    request.on('end', () => {
      const body = text ? JSON.parse(text) : {}
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(value))
      }
      if (request.url === '/api/direct/pair') {
        const proofInput = { certificateFingerprint: certificate.fingerprint, clientPublicKey: body.publicKey, nonce: body.nonce }
        const code = [...codes].find((candidate) => createHmac('sha256', candidate).update(directPairProofText('client', proofInput)).digest('base64url') === body.proof)
        if (!code) return json(401, { error: 'pairing_failed' })
        codes.delete(code)
        trusted.set(clientIdForKey(body.publicKey), body.publicKey)
        const proof = createHmac('sha256', options.lieAboutProof ? 'not the code' : code)
          .update(directPairProofText('daemon', { ...proofInput, machinePublicKey: machine.publicKey }))
          .digest('base64url')
        return json(200, { clientId: clientIdForKey(body.publicKey), machine, proof })
      }
      if (request.url === '/api/clients/challenge') {
        if (!trusted.has(body.clientId)) return json(403, { error: 'client_not_trusted' })
        const nonce = randomBytes(16).toString('base64url')
        challenges.set(nonce, body.clientId)
        return json(200, { nonce, machine })
      }
      if (request.url === '/api/clients/session') {
        const publicKey = trusted.get(body.clientId)
        const message = Buffer.from(clientAuthMessageText(machine.fingerprint, body.clientId, body.nonce))
        if (challenges.get(body.nonce) !== body.clientId || !publicKey) return json(401, {})
        const key = { key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' as const }
        if (!verify(null, message, key, Buffer.from(body.signature, 'base64url'))) return json(401, {})
        const token = randomBytes(24).toString('base64url')
        tokens.add(token)
        return json(200, { token, expiresAtMs: Date.now() + 12 * 60 * 60 * 1000 })
      }
      if (request.url === '/api/health') return json(200, { ok: true })
      if (request.url === '/api/projects') return tokens.has((request.headers.authorization ?? '').replace('Bearer ', '')) ? json(200, { projects: [] }) : json(401, {})
      json(404, {})
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, addCode: (code: string) => codes.add(code), requests: () => requests }
}

describe('addresses and commands', () => {
  it('reads host, host:port and bracketed IPv6, defaulting the port', () => {
    expect(parseDirectAddress('100.84.24.84')).toEqual({ host: '100.84.24.84', port: 3443 })
    expect(parseDirectAddress(' devbox.lan:4443 ')).toEqual({ host: 'devbox.lan', port: 4443 })
    expect(parseDirectAddress('[fd7a:115c::1]:3443')).toEqual({ host: 'fd7a:115c::1', port: 3443 })
    expect(parseDirectAddress('-oProxyCommand=x')).toBeNull()
    expect(parseDirectAddress('host:99999')).toBeNull()
    expect(parseDirectAddress('a b')).toBeNull()
  })

  it('gives the install command with the connection, and the short form for an installed machine', () => {
    expect(directCommands({ version: '0.2.0', host: 'tw', port: 3443, code: 'C'.repeat(22) })).toEqual({
      installCommand: `curl -fsSL https://github.com/imleon/cotta/releases/download/v0.2.0/install.sh | sh -s -- --version 0.2.0 --connect tw --port 3443 --pair ${'C'.repeat(22)}`,
      connectCommand: `cotta connect --listen tw --port 3443 --pair ${'C'.repeat(22)}`,
    })
  })
})

describe('pinnedFetch', () => {
  it('talks only to the pinned certificate, and sends nothing to another', async () => {
    const right = await fakeDaemon(CERT_A)
    const wrong = await fakeDaemon(CERT_B)
    const request = pinnedFetch(CERT_A.fingerprint)
    try {
      expect((await request(`https://127.0.0.1:${right.port}/api/health`)).status).toBe(200)
      const refused = await request(`https://127.0.0.1:${wrong.port}/api/health`, { headers: { Authorization: 'Bearer secret' } }).catch((error: unknown) => error)
      expect((refused as { cause?: unknown }).cause).toBeInstanceOf(CertificateMismatchError)
      expect(wrong.requests()).toBe(0)
    } finally {
      await request.close()
    }
  })
})

describe('pairDirect', () => {
  it('pairs with the code, pinning the certificate it saw and the machine key the daemon proved', async () => {
    const daemon = await fakeDaemon(CERT_A, { codes: ['x'.repeat(22)] })
    const result = await pairDirect({ host: '127.0.0.1', port: daemon.port, code: 'x'.repeat(22), identity: identity(), clientName: 'Test' })
    expect(result).toMatchObject({
      status: 'paired',
      pin: { certificateFingerprint: CERT_A.fingerprint, machinePublicKey: machine.publicKey, machineFingerprint: machine.fingerprint, machineId: 'm_test' },
    })
    expect(await peerFingerprint('127.0.0.1', daemon.port)).toBe(CERT_A.fingerprint)
  })

  it('keeps waiting while nothing listens or the code is not there yet, and refuses a daemon that cannot prove it', async () => {
    const waiting = await fakeDaemon(CERT_A)
    expect(await pairDirect({ host: '127.0.0.1', port: waiting.port, code: 'y'.repeat(22), identity: identity(), clientName: 'Test' })).toEqual({ status: 'not_yet' })
    const closed = await fakeDaemon(CERT_A)
    await new Promise((resolve) => servers.pop()?.close(resolve))
    expect(await pairDirect({ host: '127.0.0.1', port: closed.port, code: 'y'.repeat(22), identity: identity(), clientName: 'Test' })).toEqual({ status: 'not_yet' })
    const liar = await fakeDaemon(CERT_A, { codes: ['z'.repeat(22)], lieAboutProof: true })
    expect(await pairDirect({ host: '127.0.0.1', port: liar.port, code: 'z'.repeat(22), identity: identity(), clientName: 'Test' })).toMatchObject({ status: 'refused' })
  })
})

describe('DirectMachineConnection', () => {
  function connection(port: number, saved: Partial<SavedDirectMachine> = {}, locate?: DirectMachineOptions['locate']) {
    let stored: SavedDirectMachine = { id: 'direct-test', host: '127.0.0.1', port, ...saved }
    const states: MachineState[] = []
    const client = identity()
    const created = new DirectMachineConnection({
      saved: () => stored,
      save: (machine) => {
        stored = machine
      },
      identity: async () => client,
      daemonVersion: '0.2.0',
      label: 'test machine',
      clientName: 'Test',
      pairPollMs: 50,
      locate,
      reconnectDelaysMs: [60_000],
    })
    created.subscribe((state) => states.push(state))
    connections.push(created)
    return { created, states, client, stored: () => stored }
  }
  const until = async (check: () => boolean) => {
    for (let waited = 0; waited < 5000 && !check(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(check()).toBe(true)
  }

  it('shows the command, pairs once the machine has the code, then signs in and reaches the API through the pin', async () => {
    const daemon = await fakeDaemon(CERT_A)
    const { created, stored } = connection(daemon.port)
    await created.refresh()
    const state = created.current()
    expect(state.phase).toBe('awaiting_connect')
    const code = stored().pending?.code as string
    expect(state).toMatchObject({ address: `https://127.0.0.1:${daemon.port}`, connectCommand: `cotta connect --listen 127.0.0.1 --port ${daemon.port} --pair ${code}` })

    daemon.addCode(code)
    await until(() => created.current().phase === 'ready')
    expect(stored().pin?.certificateFingerprint).toBe(CERT_A.fingerprint)
    expect(stored().pending).toBeUndefined()
    const session = await created.sessionFor()
    const projects = await created.transport()(`https://127.0.0.1:${daemon.port}/api/projects`, { headers: { Authorization: `Bearer ${session?.token}` } })
    expect(projects.status).toBe(200)
  })

  it('stops with an explanation when the machine later shows another certificate', async () => {
    const other = await fakeDaemon(CERT_B)
    const { created } = connection(other.port, {
      pin: { certificateFingerprint: CERT_A.fingerprint, machinePublicKey: machine.publicKey, machineFingerprint: machine.fingerprint, machineId: 'm_test' },
    })
    await created.refresh()
    expect(created.current()).toMatchObject({ phase: 'error', message: expect.stringContaining('different certificate') })
    expect(other.requests()).toBe(0)
  })

  it('moves to where the account says the machine is now, when it stops answering where it was', async () => {
    const moved = await fakeDaemon(CERT_A, { codes: ['m'.repeat(22)] })
    const gone = await fakeDaemon(CERT_A)
    await new Promise((resolve) => servers.pop()?.close(resolve))
    let asked = 0
    const { created, client, stored } = connection(gone.port, {}, async () => {
      asked += 1
      return { host: '127.0.0.1', port: moved.port }
    })
    // Paired (where it is now); saved as last reached at the old port.
    const paired = await pairDirect({ host: '127.0.0.1', port: moved.port, code: 'm'.repeat(22), identity: client, clientName: 'Test' })
    if (paired.status !== 'paired') throw new Error('not paired')
    Object.assign(stored(), { pin: paired.pin })
    await created.refresh()
    expect(asked).toBe(1)
    expect(stored().port).toBe(moved.port)
    expect(created.current()).toMatchObject({ phase: 'ready', machine: { daemonUrl: `https://127.0.0.1:${moved.port}` } })
  })

  it('stays where it is when the account knows no other address', async () => {
    const gone = await fakeDaemon(CERT_A)
    await new Promise((resolve) => servers.pop()?.close(resolve))
    const { created, stored } = connection(
      gone.port,
      { pin: { certificateFingerprint: CERT_A.fingerprint, machinePublicKey: machine.publicKey, machineFingerprint: machine.fingerprint, machineId: 'm_test' } },
      async () => null,
    )
    await created.refresh()
    expect(stored().port).toBe(gone.port)
    expect(created.current().phase).toBe('reconnecting')
  })

  it('keeps a pending code across restarts, and makes a new one on request', async () => {
    const daemon = await fakeDaemon(CERT_A)
    const first = connection(daemon.port)
    await first.created.refresh()
    const code = first.stored().pending?.code
    const again = connection(daemon.port, { pending: first.stored().pending })
    await again.created.refresh()
    expect(again.stored().pending?.code).toBe(code)
    await again.created.act('new_code')
    expect(again.stored().pending?.code).not.toBe(code)
  })
})

describe('pairing codes', () => {
  it('never start with a dash, which the command line would read as an option', () => {
    for (let i = 0; i < 2000; i++) expect(newPairCode().startsWith('-')).toBe(false)
  })
})
