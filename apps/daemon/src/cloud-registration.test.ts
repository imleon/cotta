import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { MACHINE_HEARTBEAT_SIGNATURE_HEADER, machineHeartbeatMessage, machineRegistrationMessage } from '@cotta/shared/cloud-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountTrust, machineRecordPath, machineRecordReader, readMachineRecord, registerMachine, sendHeartbeat, startCloudHeartbeat, writeMachineRecord } from './cloud-registration.js'
import { loadOrCreateMachineIdentity, verifyEd25519 } from './machine-identity.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function identityFixture() {
  const root = await mkdtemp(join(tmpdir(), 'cotta-cloud-registration-'))
  roots.push(root)
  const dir = join(root, 'identity')
  return { dir, identity: loadOrCreateMachineIdentity(dir) }
}

function io() {
  const lines: string[] = []
  return { lines, log: (line: string) => lines.push(line), error: (line: string) => lines.push(`error: ${line}`), sleep: vi.fn(async () => {}) }
}

/** A cloud stand-in that checks every signature the way the real backend does. */
function fakeCloud(identity: { publicKey: string }, polls: Array<Record<string, unknown>>) {
  const requests: Array<{ url: string; body: string }> = []
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : ''
    requests.push({ url: String(url), body })
    if (String(url).endsWith('/v1/machines/registrations')) {
      const request = JSON.parse(body) as { publicKey: string; timestampMs: number; signature: string }
      const valid =
        request.publicKey === identity.publicKey &&
        verifyEd25519(request.publicKey, Buffer.from(machineRegistrationMessage(request.publicKey, request.timestampMs)), Buffer.from(request.signature, 'base64url'))
      if (!valid) return Response.json({ error: 'invalid_signature' }, { status: 401 })
      return Response.json(
        { registrationId: 'reg-1', userCode: 'ABCD-EFGH', verificationUrl: 'http://cloud.test/activate?code=ABCD-EFGH', expiresAtMs: Date.now() + 60_000, pollIntervalMs: 10 },
        { status: 201 },
      )
    }
    if (String(url).endsWith('/poll')) return Response.json(polls.shift() ?? { status: 'pending' })
    if (String(url).includes('/heartbeat')) {
      const signature = new Headers(init?.headers).get(MACHINE_HEARTBEAT_SIGNATURE_HEADER) ?? ''
      const digest = createHash('sha256').update(body).digest('hex')
      return verifyEd25519(identity.publicKey, Buffer.from(machineHeartbeatMessage('m_1', digest)), Buffer.from(signature, 'base64url'))
        ? Response.json({ ok: true, serverTimeMs: Date.now() })
        : Response.json({ error: 'invalid_signature' }, { status: 401 })
    }
    return new Response(null, { status: 404 })
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests }
}

describe('cotta register', () => {
  it('proves the machine key, prints the code, and records the machine once approved', async () => {
    const { dir, identity } = await identityFixture()
    const grantKeys = [{ kid: 'g1', publicKey: 'k'.repeat(43) }]
    const cloud = fakeCloud(identity, [{ status: 'pending' }, { status: 'approved', machineId: 'm_1', accountId: 'acct_1', grantKeys }])
    const output = io()

    const code = await registerMachine({ identity, cloudUrl: 'http://cloud.test', name: 'mac-mini', io: output, fetch: cloud.fetchImpl, dir })

    expect(code).toBe(0)
    expect(output.lines.join('\n')).toContain('http://cloud.test/activate?code=ABCD-EFGH')
    expect(output.lines.join('\n')).toContain(identity.fingerprint)
    expect(readMachineRecord(dir)).toMatchObject({ machineId: 'm_1', cloudUrl: 'http://cloud.test' })
    // From then on the apps of that account can use the machine.
    expect(accountTrust(readMachineRecord(dir))).toEqual({ accountId: 'acct_1', grantKeys, grantRevocations: [] })
    expect((await stat(machineRecordPath(dir))).mode & 0o777).toBe(0o600)
    expect(JSON.parse(cloud.requests[0]?.body ?? '{}')).toMatchObject({ name: 'mac-mini', publicKey: identity.publicKey, user: userInfo().username })
  })

  it('does nothing when already registered and stops when the code expires', async () => {
    const { dir, identity } = await identityFixture()
    const expired = fakeCloud(identity, [{ status: 'expired' }])
    const failed = io()
    expect(await registerMachine({ identity, cloudUrl: 'http://cloud.test', io: failed, fetch: expired.fetchImpl, dir })).toBe(1)
    expect(failed.lines.at(-1)).toContain('expired')

    await registerMachine({ identity, cloudUrl: 'http://cloud.test', io: io(), fetch: fakeCloud(identity, [{ status: 'approved', machineId: 'm_1' }]).fetchImpl, dir })
    const again = fakeCloud(identity, [])
    const output = io()
    expect(await registerMachine({ identity, cloudUrl: 'http://cloud.test', io: output, fetch: again.fetchImpl, dir })).toBe(0)
    expect(again.requests).toEqual([])
    expect(output.lines[0]).toContain('already registered')
  })
})

describe('cotta register --replace', () => {
  it('registers again over a record, which stays until the new registration is approved', async () => {
    const { dir, identity } = await identityFixture()
    await registerMachine({ identity, cloudUrl: 'http://cloud.test', io: io(), fetch: fakeCloud(identity, [{ status: 'approved', machineId: 'm_old' }]).fetchImpl, dir })

    const lapsed = fakeCloud(identity, [{ status: 'expired' }])
    expect(await registerMachine({ identity, cloudUrl: 'http://cloud.test', replace: true, io: io(), fetch: lapsed.fetchImpl, dir })).toBe(1)
    expect(readMachineRecord(dir)).toMatchObject({ machineId: 'm_old' })

    const again = fakeCloud(identity, [{ status: 'approved', machineId: 'm_new' }])
    expect(await registerMachine({ identity, cloudUrl: 'http://cloud.test', replace: true, io: io(), fetch: again.fetchImpl, dir })).toBe(0)
    expect(readMachineRecord(dir)).toMatchObject({ machineId: 'm_new' })
  })
})

describe('cloud heartbeat', () => {
  it('signs the exact body and reports unreachable clouds as status 0', async () => {
    const { identity } = await identityFixture()
    const record = { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }
    const cloud = fakeCloud(identity, [])

    expect(await sendHeartbeat({ identity, record, version: '0.2.0', fetch: cloud.fetchImpl })).toBe(200)
    expect(JSON.parse(cloud.requests[0]?.body ?? '{}')).toMatchObject({ version: '0.2.0', user: userInfo().username, name: hostname().trim() })
    expect(await sendHeartbeat({ identity, record, version: '0.2.0', fetch: (async () => Promise.reject(new Error('offline'))) as typeof fetch })).toBe(0)
  })

  it('keeps the account and its trust from the cloud, and loses the registration when the cloud no longer knows the machine', async () => {
    const { dir, identity } = await identityFixture()
    const record = { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }
    writeMachineRecord(record, dir)
    const reply = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch
    const trust = { accountId: 'acct_1', grantKeys: [{ kid: 'g1', publicKey: 'k'.repeat(43) }], grantRevocations: [{ clientId: 'c'.repeat(43), revokedAtMs: 5 }] }
    expect(accountTrust(readMachineRecord(dir))).toBeNull()

    // An older cloud says nothing of the account: the machine admits no one yet.
    await sendHeartbeat({ identity, record, version: '0.2.0', dir, fetch: reply(200, { ok: true, serverTimeMs: 1 }) })
    expect(accountTrust(readMachineRecord(dir))).toBeNull()
    await sendHeartbeat({ identity, record, version: '0.2.0', dir, fetch: reply(200, { ok: true, serverTimeMs: 1, ...trust }) })
    expect(accountTrust(readMachineRecord(dir))).toEqual(trust)
    // A malformed reply changes nothing.
    await sendHeartbeat({
      identity,
      record: readMachineRecord(dir) ?? record,
      version: '0.2.0',
      dir,
      fetch: reply(200, { ok: true, serverTimeMs: 1, accountId: 'acct_2', grantKeys: [{ kid: 'g1' }] }),
    })
    expect(readMachineRecord(dir)?.accountId).toBe('acct_1')

    // Another 404 (a wrong cloud URL) keeps the registration; the cloud saying it does not know the machine ends it.
    await sendHeartbeat({ identity, record, version: '0.2.0', dir, fetch: reply(404, { error: 'not_found' }) })
    expect(readMachineRecord(dir)).not.toBeNull()
    await sendHeartbeat({ identity, record, version: '0.2.0', dir, fetch: reply(404, { error: 'machine_not_registered' }) })
    expect(readMachineRecord(dir)).toBeNull()
  })

  it('reads the machine record again only when the file changed', async () => {
    const { dir } = await identityFixture()
    const read = machineRecordReader(dir)
    expect(read()).toBeNull()
    writeMachineRecord({ machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }, dir)
    expect(read()?.machineId).toBe('m_1')
    expect(read()).toBe(read())
    writeMachineRecord({ machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0, accountId: 'acct_1' }, dir)
    expect(read()?.accountId).toBe('acct_1')
  })

  it('reports each address with its interface, and stops listening where the cloud asks', async () => {
    const { identity } = await identityFixture()
    const record = { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }
    const address = { url: 'https://100.64.0.5:3443', certificateFingerprint: `sha256:${'a'.repeat(64)}`, interface: 'tailscale0', addedAtMs: 5 }
    const bodies: Record<string, unknown>[] = []
    const removals: unknown[] = []
    const cloud = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ ok: true, serverTimeMs: 1, removeListeners: [{ interface: 'tailscale0', requestedAtMs: 9 }] })
    }) as unknown as typeof fetch

    expect(await sendHeartbeat({ identity, record, version: '0.2.0', addresses: () => [address], removeListeners: (requests) => void removals.push(...requests), fetch: cloud })).toBe(200)
    expect(bodies[0]).toMatchObject({ addresses: [address] })
    expect(bodies[0]).not.toHaveProperty('directInterface')
    expect(removals).toEqual([{ interface: 'tailscale0', requestedAtMs: 9 }])
  })

  it('says whether it can update itself, and hands on the update the account asks for', async () => {
    const { identity } = await identityFixture()
    const record = { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }
    const bodies: Record<string, unknown>[] = []
    const requested: unknown[] = []
    const cloud = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ ok: true, serverTimeMs: 1, update: { version: '0.2.1', requestedAtMs: 9 } })
    }) as unknown as typeof fetch

    expect(await sendHeartbeat({ identity, record, version: '0.2.0', updates: { updatable: () => true, request: (update) => void requested.push(update) }, fetch: cloud })).toBe(200)
    expect(bodies[0]).toMatchObject({ updatable: true })
    expect(requested).toEqual([{ version: '0.2.1', requestedAtMs: 9 }])
    expect(await sendHeartbeat({ identity, record, version: '0.2.0', fetch: cloud })).toBe(200)
    expect(bodies[1]).toMatchObject({ updatable: false })
  })

  it('starts once registered and logs only transitions between reachable and unreachable', async () => {
    const { identity } = await identityFixture()
    let record: { machineId: string; cloudUrl: string; registeredAtMs: number } | null = null
    let online = false
    const cloud = fakeCloud(identity, [])
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => (online ? cloud.fetchImpl(url, init) : Promise.reject(new Error('offline')))) as typeof fetch
    const log = vi.fn()

    const stop = startCloudHeartbeat({ identity, record: () => record, version: '0.2.0', fetch: fetchImpl, intervalMs: 5, log })
    // Not registered yet: nothing is sent. Registering while running starts the heartbeat.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(log).not.toHaveBeenCalled()
    record = { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 }
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    online = true
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 30))
    stop()

    expect(log.mock.calls.map(([message]) => message)).toEqual(['Cloud heartbeat failed (unreachable); local operation continues.', 'Cloud heartbeat ok (m_1)'])
  })

  it('logs a heartbeat that throws (an unreadable machine record) instead of taking the daemon down', async () => {
    const { identity } = await identityFixture()
    const log = vi.fn()
    const stop = startCloudHeartbeat({
      identity,
      record: () => {
        throw new SyntaxError('Unexpected end of JSON input')
      },
      version: '0.2.0',
      intervalMs: 5,
      log,
    })
    await expect(stop.beatNow()).resolves.toBeUndefined()
    stop()
    expect(log).toHaveBeenCalledWith('Cloud heartbeat skipped: Unexpected end of JSON input')
  })

  it('explains a cloud it cannot reach instead of crashing', async () => {
    const { identity } = await identityFixture()
    const lines: string[] = []
    const fetchImpl = (async () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }))) as unknown as typeof fetch
    const dir = await mkdtemp(join(tmpdir(), 'cotta-reg-'))
    const code = await registerMachine({
      identity,
      cloudUrl: 'https://cloud.test',
      io: { log: (line) => lines.push(line), error: (line) => lines.push(line), sleep: async () => {} },
      fetch: fetchImpl,
      dir,
    })
    expect(code).toBe(1)
    expect(lines[0]).toBe('Could not reach https://cloud.test (ETIMEDOUT).')
    expect(lines[1]).toContain('HTTPS_PROXY')
  })
})
