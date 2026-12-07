import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto'
import {
  ACCESS_GRANT_TTL_MS,
  accessGrantMessage,
  accessGrantPayloadSchema,
  MACHINE_HEARTBEAT_SIGNATURE_HEADER,
  MACHINE_UPDATE_WINDOW_MS,
  machineHeartbeatMessage,
  machineRegistrationMessage,
  splitAccessGrant,
} from '@cotta/shared/cloud-protocol'
import { describe, expect, it } from 'vitest'
import { browserName, createCloudApp, safeReturnPath } from './app.js'
import type { GitHubClient, GitHubTokenPoll } from './github.js'
import { createGrantSigner, type GrantSigner } from './grants.js'
import { testDatabase } from './test-database.js'

function machineKey(): { privateKey: KeyObject; publicKey: string; fingerprint: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = (publicKey.export({ format: 'jwk' }) as { x: string }).x
  return { privateKey, publicKey: raw, fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(raw, 'base64url')).digest('base64url')}` }
}

function signed(key: KeyObject, message: string): string {
  return sign(null, Buffer.from(message), key).toString('base64url')
}

function fakeGitHub(user = { id: 42, login: 'octo' }) {
  const polls: GitHubTokenPoll[] = []
  const github: GitHubClient = {
    startDeviceFlow: async () => ({ deviceCode: 'device-code', userCode: 'GH-CODE', verificationUri: 'https://github.com/login/device', expiresInS: 900, intervalS: 5 }),
    pollToken: async () => polls.shift() ?? { status: 'pending' },
    user: async () => user,
    web: {
      authorizeUrl: ({ redirectUri, state }) => `https://github.test/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`,
      exchangeCode: async ({ code, redirectUri }) => (code === 'good-code' && redirectUri === 'https://cloud.test/v1/auth/github/callback' ? 'gh-token' : null),
    },
  }
  return { github, polls }
}

function setup(user?: { id: number; login: string }, latestVersion?: () => Promise<string | null>, grantSigner?: GrantSigner | null) {
  let now = 1_000_000
  const db = testDatabase()
  const { github, polls } = fakeGitHub(user)
  const app = createCloudApp({ db, github, now: () => now, latestVersion, grantSigner })
  const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(`https://cloud.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return {
    app,
    db,
    polls,
    json,
    advance: (ms: number) => {
      now += ms
    },
    now: () => now,
  }
}

async function signIn(context: ReturnType<typeof setup>): Promise<string> {
  const { flowId } = (await (await context.json('/v1/auth/github/start', {})).json()) as { flowId: string }
  context.polls.push({ status: 'approved', accessToken: 'gh-token' })
  const response = await context.json('/v1/auth/github/poll', { flowId })
  expect(await response.json()).toEqual({ status: 'approved', account: { githubLogin: 'octo' } })
  const cookie = response.headers.get('Set-Cookie')?.split(';')[0]
  if (!cookie) throw new Error('no session cookie')
  return cookie
}

/** A session cookie for a second account (GitHub user 7) on the same database. */
async function setupOtherAccount(context: ReturnType<typeof setup>): Promise<string> {
  const { github, polls } = fakeGitHub({ id: 7, login: 'other' })
  const app = createCloudApp({ db: context.db, github, now: context.now })
  const post = (path: string, body: unknown) => app.request(`https://cloud.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const { flowId } = (await (await post('/v1/auth/github/start', {})).json()) as { flowId: string }
  polls.push({ status: 'approved', accessToken: 'gh-token' })
  const cookie = (await post('/v1/auth/github/poll', { flowId })).headers.get('Set-Cookie')?.split(';')[0]
  if (!cookie) throw new Error('no session cookie')
  return cookie
}

async function register(context: ReturnType<typeof setup>, key = machineKey(), name = 'mac-mini', user?: string) {
  const timestampMs = context.now()
  const response = await context.json('/v1/machines/registrations', {
    publicKey: key.publicKey,
    name,
    platform: 'darwin',
    ...(user ? { user } : {}),
    timestampMs,
    signature: signed(key.privateKey, machineRegistrationMessage(key.publicKey, timestampMs)),
  })
  return { response, key }
}

describe('account login', () => {
  it('signs in through the GitHub device flow, keyed by the numeric GitHub id', async () => {
    const context = setup()
    const { flowId, userCode } = (await (await context.json('/v1/auth/github/start', {})).json()) as { flowId: string; userCode: string }
    expect(userCode).toBe('GH-CODE')

    // Polls earlier than GitHub's interval are answered locally.
    expect(await (await context.json('/v1/auth/github/poll', { flowId })).json()).toEqual({ status: 'pending' })
    context.advance(5000)
    context.polls.push({ status: 'approved', accessToken: 'gh-token' })
    const approved = await context.json('/v1/auth/github/poll', { flowId })
    const cookie = approved.headers.get('Set-Cookie') ?? ''

    expect(cookie).toMatch(/cotta_cloud_session=.+HttpOnly/)
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).toContain('Secure')
    expect(await (await context.app.request('https://cloud.test/v1/auth/session', { headers: { Cookie: cookie.split(';')[0] ?? '' } })).json()).toEqual({ account: { githubLogin: 'octo' } })
    expect(context.db.raw.prepare('SELECT github_id, github_login FROM accounts').all()).toEqual([{ github_id: 42, github_login: 'octo' }])
  })

  it('keeps one account when the GitHub login is renamed', async () => {
    const context = setup()
    await signIn(context)
    const renamed = fakeGitHub({ id: 42, login: 'octo-renamed' })
    const app = createCloudApp({ db: context.db, github: renamed.github, now: context.now })
    const post = (path: string, body: unknown) => app.request(`https://cloud.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const { flowId } = (await (await post('/v1/auth/github/start', {})).json()) as { flowId: string }
    renamed.polls.push({ status: 'approved', accessToken: 'gh-token' })
    await post('/v1/auth/github/poll', { flowId })

    expect(context.db.raw.prepare('SELECT github_id, github_login FROM accounts').all()).toEqual([{ github_id: 42, github_login: 'octo-renamed' }])
  })

  it('rejects account routes without a session', async () => {
    const context = setup()
    expect((await context.app.request('https://cloud.test/v1/machines')).status).toBe(401)
  })
})

describe('machine registration', () => {
  it('registers a machine through a code approved by a signed-in account', async () => {
    const context = setup()
    const cookie = await signIn(context)
    const { response, key } = await register(context)
    expect(response.status).toBe(201)
    const registration = (await response.json()) as { registrationId: string; userCode: string; verificationUrl: string }
    expect(registration.userCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(registration.verificationUrl).toBe(`https://cloud.test/activate?code=${registration.userCode}`)
    expect(await (await context.json(`/v1/machines/registrations/${registration.registrationId}/poll`, {})).json()).toEqual({ status: 'pending' })

    const lookup = await context.app.request(`https://cloud.test/v1/machines/registrations/lookup/${registration.userCode.toLowerCase()}`, { headers: { Cookie: cookie } })
    expect(await lookup.json()).toMatchObject({ name: 'mac-mini', platform: 'darwin', fingerprint: key.fingerprint, status: 'pending' })
    const approved = await context.json('/v1/machines/registrations/approve', { userCode: registration.userCode }, { Cookie: cookie })
    expect(approved.status).toBe(201)
    const { machineId } = (await approved.json()) as { machineId: string }

    const accountId = (context.db.raw.prepare('SELECT account_id FROM accounts').get() as { account_id: string }).account_id
    // Without grant keys configured the machine learns its account and an empty key set.
    expect(await (await context.json(`/v1/machines/registrations/${registration.registrationId}/poll`, {})).json()).toEqual({ status: 'approved', machineId, accountId, grantKeys: [] })
    const machines = (await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: unknown[] }
    expect(machines.machines).toEqual([
      {
        machineId,
        name: 'mac-mini',
        platform: 'darwin',
        user: null,
        fingerprint: key.fingerprint,
        version: null,
        registeredAtMs: context.now(),
        lastSeenAtMs: null,
        online: false,
        addresses: [],
        directInterface: null,
        updateAvailable: false,
        updatable: false,
        update: null,
      },
    ])
  })

  it('requires proof of the machine key, a fresh timestamp and an unregistered key', async () => {
    const context = setup()
    const key = machineKey()
    const other = machineKey()
    const timestampMs = context.now()
    const forged = await context.json('/v1/machines/registrations', {
      publicKey: key.publicKey,
      name: 'm',
      platform: 'linux',
      timestampMs,
      signature: signed(other.privateKey, machineRegistrationMessage(key.publicKey, timestampMs)),
    })
    const stale = await context.json('/v1/machines/registrations', {
      publicKey: key.publicKey,
      name: 'm',
      platform: 'linux',
      timestampMs: timestampMs - 10 * 60 * 1000,
      signature: signed(key.privateKey, machineRegistrationMessage(key.publicKey, timestampMs - 10 * 60 * 1000)),
    })
    expect(forged.status).toBe(401)
    expect(stale.status).toBe(400)

    const cookie = await signIn(context)
    const { response } = await register(context, key)
    const { userCode } = (await response.json()) as { userCode: string }
    await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })
    expect((await register(context, key)).response.status).toBe(409)
  })

  it('expires unapproved codes and refuses form posts', async () => {
    const context = setup()
    const cookie = await signIn(context)
    const { response } = await register(context)
    const { registrationId, userCode } = (await response.json()) as { registrationId: string; userCode: string }

    const formPost = await context.app.request('https://cloud.test/v1/machines/registrations/approve', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `userCode=${userCode}`,
    })
    expect(formPost.status).toBe(415)
    context.advance(15 * 60 * 1000)
    expect((await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })).status).toBe(404)
    expect(await (await context.json(`/v1/machines/registrations/${registrationId}/poll`, {})).json()).toEqual({ status: 'expired' })
  })
})

describe('heartbeat and directory', () => {
  async function registeredMachine(latestVersion?: () => Promise<string | null>, user?: string) {
    const context = setup(undefined, latestVersion)
    const cookie = await signIn(context)
    const { response, key } = await register(context, undefined, undefined, user)
    const { userCode } = (await response.json()) as { userCode: string }
    const { machineId } = (await (await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })).json()) as { machineId: string }
    const heartbeat = (body: string, signingKey = key.privateKey, id = machineId) =>
      context.app.request(`https://cloud.test/v1/machines/${id}/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signed(signingKey, machineHeartbeatMessage(id, createHash('sha256').update(body).digest('hex'))),
        },
        body,
      })
    return { context, cookie, machineId, heartbeat, key }
  }

  it('marks a machine online from a signed heartbeat and offline once it goes quiet', async () => {
    const { context, cookie, heartbeat } = await registeredMachine()
    const response = await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' }))
    expect(await response.json()).toMatchObject({ ok: true, serverTimeMs: context.now() })

    const list = async () =>
      ((await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ online: boolean; version: string }> }).machines[0]
    expect(await list()).toMatchObject({ online: true, version: '0.2.0' })
    context.advance(150 * 1000)
    expect(await list()).toMatchObject({ online: false })
  })

  it("lists the OS user a machine's daemon runs as, from registration and then its heartbeats", async () => {
    const { context, cookie, heartbeat } = await registeredMachine(undefined, 'runner')
    const user = async () =>
      ((await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ user: string | null }> }).machines[0]?.user
    expect(await user()).toBe('runner')
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin', user: 'imleon' }))).status).toBe(200)
    expect(await user()).toBe('imleon')
    // A daemon that doesn't say keeps the one known.
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' }))).status).toBe(200)
    expect(await user()).toBe('imleon')
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin', user: 'two words' }))).status).toBe(400)
  })

  it("follows a machine's host name from its heartbeats until the account renames it", async () => {
    const { context, cookie, heartbeat, machineId } = await registeredMachine()
    const name = async () => ((await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ name: string }> }).machines[0]?.name
    const beat = (extra: Record<string, unknown>) => heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin', ...extra }))
    expect((await beat({ name: 'studio' })).status).toBe(200)
    expect(await name()).toBe('studio')
    // A daemon that doesn't say keeps the one known.
    expect((await beat({})).status).toBe(200)
    expect(await name()).toBe('studio')
    // Renamed on the account: the host name no longer changes it.
    await context.app.request(`https://cloud.test/v1/machines/${machineId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'office' }),
    })
    expect((await beat({ name: 'studio-2' })).status).toBe(200)
    expect(await name()).toBe('office')
  })

  it('keeps no account preferences', async () => {
    const { context, cookie } = await registeredMachine()
    expect((await context.app.request('https://cloud.test/v1/account/preferences', { headers: { Cookie: cookie } })).status).toBe(404)
  })

  it('ignores the clients a daemon from before access grants reports, and keeps no per-machine client list', async () => {
    const { context, cookie, heartbeat, machineId } = await registeredMachine()
    const client = { clientId: 'a'.repeat(43), name: 'Cotta Desktop on mac', fingerprint: 'SHA256:a', approvedAtMs: 1, revokedAtMs: null }
    const response = await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin', clients: [client] }))
    expect(response.status).toBe(200)
    expect(await response.json()).not.toHaveProperty('revokeClients')
    expect((await context.app.request(`https://cloud.test/v1/machines/${machineId}/clients`, { headers: { Cookie: cookie } })).status).toBe(404)
    const revokeOne = await context.app.request(`https://cloud.test/v1/machines/${machineId}/clients/${client.clientId}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    })
    expect(revokeOne.status).toBe(404)
  })

  it('rejects heartbeats signed by another key, with a tampered body, or for an unknown machine', async () => {
    const { context, heartbeat, machineId, key } = await registeredMachine()
    const body = JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' })

    expect((await heartbeat(body, machineKey().privateKey)).status).toBe(401)
    expect((await heartbeat(body, undefined, 'm_unknown')).status).toBe(404)
    const tampered = await context.app.request(`https://cloud.test/v1/machines/${machineId}/heartbeat`, {
      method: 'POST',
      headers: { [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signed(key.privateKey, machineHeartbeatMessage(machineId, createHash('sha256').update(body).digest('hex'))) },
      body: body.replace('0.2.0', '9.9.9'),
    })
    expect(tampered.status).toBe(401)
  })

  it("lists the direct addresses from a machine's latest heartbeat, and clears them when one comes without", async () => {
    const { context, cookie, heartbeat } = await registeredMachine()
    const address = { url: 'https://100.84.24.84:3443', certificateFingerprint: `sha256:${'ab'.repeat(32)}` }
    const list = async () =>
      ((await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ addresses: unknown[] }> }).machines[0]

    expect(await list()).toMatchObject({ addresses: [] })
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux', addresses: [address] }))).status).toBe(200)
    expect(await list()).toMatchObject({ addresses: [address], directInterface: null })
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux', addresses: [address], directInterface: 'tailscale0' }))).status).toBe(200)
    expect(await list()).toMatchObject({ addresses: [address], directInterface: 'tailscale0' })
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux' }))).status).toBe(200)
    expect(await list()).toMatchObject({ addresses: [], directInterface: null })

    const plain = JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux', addresses: [{ ...address, url: 'http://100.84.24.84:3443' }] })
    expect((await heartbeat(plain)).status).toBe(400)
  })

  it('has a machine stop listening on an interface the account removes, and forgets the request once it did', async () => {
    const { context, cookie, heartbeat, machineId } = await registeredMachine()
    const fingerprint = `sha256:${'ab'.repeat(32)}`
    const lan = { url: 'https://192.168.1.5:3443', certificateFingerprint: fingerprint, interface: 'en0', addedAtMs: 100 }
    const tailnet = { url: 'https://100.84.24.84:3443', certificateFingerprint: fingerprint, interface: 'tailscale0', addedAtMs: 100 }
    const beat = async (addresses: object[]) =>
      (await (await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux', addresses }))).json()) as { removeListeners?: unknown[] }
    const list = async () =>
      (
        (await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as {
          machines: Array<{ addresses: Array<{ interface: string; removing: boolean }> }>
        }
      ).machines[0]?.addresses
    const removeListener = (name: string, machine = machineId) =>
      context.app.request(`https://cloud.test/v1/machines/${machine}/listeners/${name}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })

    expect(await beat([lan, tailnet])).not.toHaveProperty('removeListeners')
    expect(await list()).toEqual([
      { ...lan, removing: false },
      { ...tailnet, removing: false },
    ])
    expect((await removeListener('en0')).status).toBe(200)
    const requestedAtMs = context.now()
    expect((await list())?.map((address) => [address.interface, address.removing])).toEqual([
      ['en0', true],
      ['tailscale0', false],
    ])
    // Sent with every reply until the machine stops listening there; then forgotten.
    expect((await beat([lan, tailnet])).removeListeners).toEqual([{ interface: 'en0', requestedAtMs }])
    expect((await beat([tailnet])).removeListeners).toBeUndefined()
    expect(context.db.raw.prepare('SELECT count(*) AS n FROM machine_listener_removals').get()).toEqual({ n: 0 })
    // Listening there again later is not undone by the old request.
    expect(await beat([{ ...lan, addedAtMs: requestedAtMs + 1 }, tailnet])).not.toHaveProperty('removeListeners')

    expect((await removeListener('en0', 'm_unknown')).status).toBe(404)
    expect((await removeListener('x'.repeat(65))).status).toBe(400)
  })

  it("names the interface of an older daemon's addresses from the one it reports beside them", async () => {
    const { context, cookie, heartbeat } = await registeredMachine()
    const address = { url: 'https://100.84.24.84:3443', certificateFingerprint: `sha256:${'ab'.repeat(32)}` }
    await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'linux', addresses: [address], directInterface: 'tailscale0' }))
    const { machines } = (await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ addresses: unknown[] }> }
    expect(machines[0]?.addresses).toEqual([{ ...address, interface: 'tailscale0', removing: false }])
  })

  it('renames a machine for its owner only', async () => {
    const { context, cookie, machineId } = await registeredMachine()
    const rename = (name: unknown, headers: Record<string, string> = { Cookie: cookie }) =>
      context.app.request(`https://cloud.test/v1/machines/${machineId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name }) })
    expect(await (await rename('  studio  ')).json()).toEqual({ ok: true, name: 'studio' })
    expect((await rename('')).status).toBe(400)
    expect((await rename('x'.repeat(200))).status).toBe(400)
    expect((await rename('other', { Cookie: await setupOtherAccount(context) })).status).toBe(404)
    const listed = (await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ name: string }> }
    expect(listed.machines[0]?.name).toBe('studio')
  })

  it('marks machines whose daemon is older than the newest release, and none when that is unknown', async () => {
    let latest: string | null = '0.2.0-alpha.21'
    const { context, cookie, heartbeat } = await registeredMachine(async () => latest)
    const list = async () =>
      (await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { latestVersion: string | null; machines: Array<{ updateAvailable: boolean }> }
    // Never reported a version yet.
    expect(await list()).toMatchObject({ latestVersion: '0.2.0-alpha.21', machines: [{ updateAvailable: false }] })
    await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0-alpha.20', platform: 'darwin' }))
    expect((await list()).machines[0]?.updateAvailable).toBe(true)
    await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0-alpha.21', platform: 'darwin' }))
    expect((await list()).machines[0]?.updateAvailable).toBe(false)
    latest = null
    expect(await list()).toMatchObject({ latestVersion: null, machines: [{ updateAvailable: false }] })
  })

  it('asks an updatable machine to update to the newest release at its heartbeats, until it runs it or the request stalls', async () => {
    const { context, cookie, heartbeat, machineId } = await registeredMachine(async () => '0.2.1')
    const beat = async (extra: Record<string, unknown> = {}) =>
      (await (await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin', updatable: true, ...extra }))).json()) as { update?: unknown }
    const ask = () => context.app.request(`https://cloud.test/v1/machines/${machineId}/update`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })
    const listed = async () =>
      ((await (await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: cookie } })).json()) as { machines: Array<{ updatable: boolean; update: unknown }> }).machines[0]

    // Offline, or a daemon that can't update itself: refused.
    expect((await ask()).status).toBe(409)
    expect(await beat({ updatable: false })).not.toHaveProperty('update')
    expect(await (await ask()).json()).toEqual({ error: 'not_updatable' })

    expect(await beat()).not.toHaveProperty('update')
    expect(await listed()).toMatchObject({ updatable: true, update: null })
    expect(await (await ask()).json()).toEqual({ ok: true, version: '0.2.1' })
    const requestedAtMs = context.now()
    expect((await beat()).update).toEqual({ version: '0.2.1', requestedAtMs })
    expect(await listed()).toMatchObject({ update: { version: '0.2.1', state: 'pending' } })

    // Past the window it is no longer sent, and shows as stalled until asked again.
    context.advance(MACHINE_UPDATE_WINDOW_MS)
    expect(await beat()).not.toHaveProperty('update')
    expect(await listed()).toMatchObject({ update: { state: 'stalled' } })
    expect((await ask()).status).toBe(200)
    expect((await beat()).update).toMatchObject({ version: '0.2.1' })

    // Running it: done, and forgotten.
    expect(await beat({ version: '0.2.1' })).not.toHaveProperty('update')
    expect(await listed()).toMatchObject({ update: null })
    expect(await (await ask()).json()).toEqual({ error: 'up_to_date' })
  })

  it('lets the owner remove a machine, after which its heartbeats are refused', async () => {
    const { context, cookie, machineId, heartbeat } = await registeredMachine()
    const removed = await context.app.request(`https://cloud.test/v1/machines/${machineId}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })
    expect(removed.status).toBe(200)
    expect((await heartbeat(JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' }))).status).toBe(404)
  })
})

describe('app sign-in', () => {
  const redirect = 'http://127.0.0.1:53111/callback'
  const verifier = 'v'.repeat(43)
  const challenge = createHash('sha256').update(verifier).digest('base64url')

  async function appLogin(context: ReturnType<typeof setup>, query: Record<string, string> = {}) {
    const params = new URLSearchParams({ client: 'app', redirect, state: 'app-state-0123456789', challenge, ...query })
    const start = await context.app.request(`https://cloud.test/v1/auth/github/login?${params}`)
    if (start.status !== 302) return { start }
    const state = new URL(start.headers.get('Location') ?? '').searchParams.get('state') ?? ''
    const cookie = start.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    const callback = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=good-code&state=${state}`, { headers: { Cookie: cookie } })
    return { start, callback, location: new URL(callback.headers.get('Location') ?? '') }
  }

  const exchange = (context: ReturnType<typeof setup>, code: string, codeVerifier = verifier, extra: Record<string, string> = {}) =>
    context.json('/v1/auth/app/exchange', { code, codeVerifier, name: 'Cotta Desktop on mac', ...extra })
  const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })

  it('sends the browser back to the loopback callback with a one-time code the app trades, with its verifier, for a token', async () => {
    const context = setup()
    const { location } = await appLogin(context)
    expect(`${location?.origin}${location?.pathname}`).toBe(redirect)
    expect(location?.searchParams.get('state')).toBe('app-state-0123456789')
    const code = location?.searchParams.get('code') ?? ''

    const response = await exchange(context, code)
    expect(response.status).toBe(200)
    const { token, account } = (await response.json()) as { token: string; account: unknown }
    expect(account).toEqual({ githubLogin: 'octo' })
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(token))).status).toBe(200)
    // A token is not a cookie, and the code works once.
    expect((await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: `cotta_cloud_session=${token}` } })).status).toBe(401)
    expect((await exchange(context, code)).status).toBe(401)
  })

  it('refuses a code without the right verifier, or after it expires, and burns it either way', async () => {
    const context = setup()
    const first = (await appLogin(context)).location?.searchParams.get('code') ?? ''
    expect((await exchange(context, first, 'w'.repeat(43))).status).toBe(401)
    expect((await exchange(context, first)).status).toBe(401)
    const second = (await appLogin(context)).location?.searchParams.get('code') ?? ''
    context.advance(3 * 60 * 1000)
    expect((await exchange(context, second)).status).toBe(401)
  })

  it('returns only to a loopback callback, and reports a failure there', async () => {
    const context = setup()
    for (const unsafe of ['https://evil.example/callback', 'http://evil.example:1/callback', 'http://127.0.0.1/callback', 'http://127.0.0.1:1/other', 'http://127.0.0.1:1/callback?x=1']) {
      expect((await appLogin(context, { redirect: unsafe })).start.status).toBe(400)
    }
    expect((await appLogin(context, { challenge: 'short' })).start.status).toBe(400)
    expect((await appLogin(context, { redirect: 'http://[::1]:5000/callback' })).start.status).toBe(302)

    const start = await context.app.request(`https://cloud.test/v1/auth/github/login?${new URLSearchParams({ client: 'app', redirect, state: 'app-state-0123456789', challenge })}`)
    const state = new URL(start.headers.get('Location') ?? '').searchParams.get('state') ?? ''
    const cookie = start.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    const denied = await context.app.request(`https://cloud.test/v1/auth/github/callback?error=access_denied&state=${state}`, { headers: { Cookie: cookie } })
    const location = new URL(denied.headers.get('Location') ?? '')
    expect(location.searchParams.get('error')).toBe('denied')
    expect(location.searchParams.get('state')).toBe('app-state-0123456789')
    // Without the browser's state the callback cannot know the app asked: back to the site, not a loopback.
    const forged = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=good-code&state=${state}`)
    expect(forged.headers.get('Location')).toBe('/?login_error=state_mismatch')
  })

  it('lists signed-in apps for revoking on the web, keeps a used one alive, and signs one out', async () => {
    const context = setup()
    const login = async () => ((await (await exchange(context, (await appLogin(context)).location?.searchParams.get('code') ?? '')).json()) as { token: string }).token
    const first = await login()
    const second = await login()
    const listed = (await (await context.app.request('https://cloud.test/v1/auth/apps', bearer(second))).json()) as { apps: Array<{ id: string; name: string; current: boolean }> }
    expect(listed.apps.map((app) => [app.name, app.current])).toEqual([
      ['Cotta Desktop on mac', false],
      ['Cotta Desktop on mac', true],
    ])

    // Used within 90 days it stays signed in.
    context.advance(80 * 24 * 60 * 60 * 1000)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(first))).status).toBe(200)
    context.advance(80 * 24 * 60 * 60 * 1000)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(first))).status).toBe(200)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(second))).status).toBe(401)

    const cookie = await signIn(context)
    const revoke = await context.app.request(`https://cloud.test/v1/auth/apps/${listed.apps[0]?.id}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })
    expect(revoke.status).toBe(200)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(first))).status).toBe(401)

    const third = await login()
    expect((await context.app.request('https://cloud.test/v1/auth/logout', { method: 'POST', ...bearer(third) })).status).toBe(200)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(third))).status).toBe(401)
  })
  it("takes an app's access away: signs out every sign-in of its key and has the account's machines refuse its grants", async () => {
    const context = setup()
    const clientId = 'c'.repeat(43)
    const login = async (extra: Record<string, string> = {}) =>
      ((await (await exchange(context, (await appLogin(context)).location?.searchParams.get('code') ?? '', verifier, extra)).json()) as { token: string }).token
    const token = await login({ clientId })
    const again = await login({ clientId })
    const keyless = await login()
    expect((await exchange(context, (await appLogin(context)).location?.searchParams.get('code') ?? '', verifier, { clientId: 'short' })).status).toBe(400)

    const cookie = await signIn(context)
    const { response, key } = await register(context)
    const { userCode } = (await response.json()) as { userCode: string }
    const { machineId } = (await (await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })).json()) as { machineId: string }
    const body = JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' })
    const beat = async () =>
      (await (
        await context.app.request(`https://cloud.test/v1/machines/${machineId}/heartbeat`, {
          method: 'POST',
          headers: { [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signed(key.privateKey, machineHeartbeatMessage(machineId, createHash('sha256').update(body).digest('hex'))) },
          body,
        })
      ).json()) as { grantRevocations: Array<{ clientId: string }> }
    expect((await beat()).grantRevocations).toEqual([])

    const apps = (await (await context.app.request('https://cloud.test/v1/auth/apps', { headers: { Cookie: cookie } })).json()) as { apps: Array<{ id: string; clientId: string | null }> }
    expect(apps.apps.map((app) => app.clientId)).toEqual([clientId, clientId, null])
    const revoke = await context.app.request(`https://cloud.test/v1/auth/apps/${apps.apps[0]?.id}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })
    expect(await revoke.json()).toEqual({ ok: true })
    // Every sign-in of that key ends; another app's does not.
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(token))).status).toBe(401)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(again))).status).toBe(401)
    expect((await context.app.request('https://cloud.test/v1/machines', bearer(keyless))).status).toBe(200)
    expect((await beat()).grantRevocations.map((revocation) => revocation.clientId)).toEqual([clientId])
  })

  it('keeps which machines each app reaches, as it reports them, and shows it with the apps', async () => {
    const context = setup()
    const clientId = 'c'.repeat(43)
    const login = async (extra: Record<string, string> = {}) =>
      ((await (await exchange(context, (await appLogin(context)).location?.searchParams.get('code') ?? '', verifier, extra)).json()) as { token: string }).token
    const token = await login({ clientId })
    const keyless = await login()
    const cookie = await signIn(context)
    const { response } = await register(context)
    const { userCode } = (await response.json()) as { userCode: string }
    const { machineId } = (await (await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })).json()) as { machineId: string }
    const report = (bearerToken: string, connections: unknown[]) =>
      context.app.request('https://cloud.test/v1/auth/apps/current/connections', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ connections }),
      })
    const listed = async () =>
      ((await (await context.app.request('https://cloud.test/v1/auth/apps', { headers: { Cookie: cookie } })).json()) as { apps: Array<{ clientId: string | null; connections: unknown[] }> }).apps

    // A machine not on the account is skipped; `via` from older apps is ignored; an app without a key can't report.
    expect(
      await (
        await report(token, [
          { machineId, via: 'direct', connected: true },
          { machineId: 'm_other', connected: true },
        ])
      ).json(),
    ).toEqual({ ok: true, accepted: 1 })
    expect((await report(token, [{ machineId, connected: 'yes' }])).status).toBe(400)
    expect((await report(keyless, [])).status).toBe(403)
    expect((await listed()).map((app) => app.connections)).toEqual([[{ machineId, connected: true, lastConnectedAtMs: context.now(), reportedAtMs: context.now() }], []])

    // Disconnected, it keeps when it last was; an app that stops reporting is no longer shown connected.
    const connectedAt = context.now()
    context.advance(60_000)
    await report(token, [{ machineId, connected: false }])
    expect((await listed())[0]?.connections).toEqual([{ machineId, connected: false, lastConnectedAtMs: connectedAt, reportedAtMs: context.now() }])
    await report(token, [{ machineId, connected: true }])
    context.advance(4 * 60_000)
    expect((await listed())[0]?.connections).toMatchObject([{ connected: false }])
    // A machine left out is no longer reached that way.
    await report(token, [])
    expect((await listed())[0]?.connections).toEqual([])
  })
})

describe('signed-in browsers', () => {
  it('lists the browsers signed in to the account, marks this one, and signs another out', async () => {
    const context = setup()
    const first = await signIn(context)
    context.advance(1000)
    const second = await signIn(context)
    const list = async (cookie: string) =>
      (await (await context.app.request('https://cloud.test/v1/auth/browsers', { headers: { Cookie: cookie } })).json()) as { browsers: Array<{ id: string; name: string; current: boolean }> }
    const listed = await list(second)
    expect(listed.browsers.map((browser) => [browser.name, browser.current])).toEqual([
      ['Browser', false],
      ['Browser', true],
    ])
    const signOut = (id: string, cookie: string) =>
      context.app.request(`https://cloud.test/v1/auth/browsers/${id}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })
    expect((await signOut(listed.browsers[0]?.id ?? '', await setupOtherAccount(context))).status).toBe(404)
    expect((await signOut(listed.browsers[0]?.id ?? '', second)).status).toBe(200)
    expect((await context.app.request('https://cloud.test/v1/machines', { headers: { Cookie: first } })).status).toBe(401)
    expect((await list(second)).browsers).toHaveLength(1)
  })

  it('names a browser from its User-Agent', () => {
    expect(browserName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36')).toBe('Chrome on macOS')
    expect(browserName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15')).toBe('Safari on macOS')
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile Safari/604.1')).toBe('Safari on iOS')
    expect(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge on Windows')
    expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe('Firefox on Linux')
    expect(browserName(undefined)).toBe('Browser')
  })
})

describe('browser sign-in', () => {
  async function startLogin(context: ReturnType<typeof setup>, returnPath: string) {
    const start = await context.app.request(`https://cloud.test/v1/auth/github/login?return=${encodeURIComponent(returnPath)}`)
    expect(start.status).toBe(302)
    const location = new URL(start.headers.get('Location') ?? '')
    const cookie = start.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    expect(cookie).toMatch(/^cotta_cloud_oauth=/)
    expect(start.headers.get('Set-Cookie')).toContain('HttpOnly')
    return { state: location.searchParams.get('state') ?? '', cookie, redirectUri: location.searchParams.get('redirect_uri') }
  }

  it('signs in through GitHub and returns to the page that asked', async () => {
    const context = setup()
    expect(await (await context.app.request('https://cloud.test/v1/auth/config')).json()).toEqual({ webLogin: true })
    const { state, cookie, redirectUri } = await startLogin(context, '/activate?code=ABCD-EFGH')
    expect(redirectUri).toBe('https://cloud.test/v1/auth/github/callback')

    const callback = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=good-code&state=${state}`, { headers: { Cookie: cookie } })
    expect(callback.status).toBe(302)
    expect(callback.headers.get('Location')).toBe('/activate?code=ABCD-EFGH')
    const session = callback.headers
      .getSetCookie()
      .find((value) => value.startsWith('cotta_cloud_session='))
      ?.split(';')[0]
    expect(session).toBeTruthy()
    expect(await (await context.app.request('https://cloud.test/v1/auth/session', { headers: { Cookie: session ?? '' } })).json()).toEqual({ account: { githubLogin: 'octo' } })
  })

  it("refuses a callback without this browser's state, or with a code GitHub rejects", async () => {
    const context = setup()
    const { state, cookie } = await startLogin(context, '/activate')
    const forged = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=good-code&state=${state}`)
    expect(forged.headers.get('Location')).toBe('/?login_error=state_mismatch')
    const rejected = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=bad-code&state=${state}`, { headers: { Cookie: cookie } })
    expect(rejected.headers.get('Location')).toBe('/activate?login_error=code_rejected')
    expect(rejected.headers.getSetCookie().some((value) => value.startsWith('cotta_cloud_session='))).toBe(false)
  })

  it('only returns to paths on this site', () => {
    expect(safeReturnPath('/activate?code=X')).toBe('/activate?code=X')
    for (const unsafe of [undefined, '', 'https://evil.example', '//evil.example/x', '/\\evil.example', 'activate']) expect(safeReturnPath(unsafe)).toBe('/')
  })

  it('is unavailable without a client secret, leaving the device-code login', async () => {
    const db = testDatabase()
    const { github } = fakeGitHub()
    const app = createCloudApp({ db, github: { ...github, web: undefined } })
    expect(await (await app.request('https://cloud.test/v1/auth/config')).json()).toEqual({ webLogin: false })
    expect((await app.request('https://cloud.test/v1/auth/github/login')).status).toBe(404)
  })
})

/** A grant-signing key list as the `ACCESS_GRANT_KEYS` secret holds it. */
function grantKeySecret(kids: string[]): string {
  return JSON.stringify(
    kids.map((kid) => {
      const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as { x: string; d: string }
      return { kty: 'OKP', crv: 'Ed25519', kid, x: jwk.x, d: jwk.d }
    }),
  )
}

describe('access grants', () => {
  const redirect = 'http://127.0.0.1:53111/callback'
  const verifier = 'v'.repeat(43)
  const challenge = createHash('sha256').update(verifier).digest('base64url')

  /** An app signed in with a client key, as Desktop does; returns its token and key. */
  async function appWithKey(context: ReturnType<typeof setup>) {
    const key = machineKey()
    const clientId = createHash('sha256').update(Buffer.from(key.publicKey, 'base64url')).digest('base64url')
    const params = new URLSearchParams({ client: 'app', redirect, state: 'app-state-0123456789', challenge })
    const start = await context.app.request(`https://cloud.test/v1/auth/github/login?${params}`)
    const state = new URL(start.headers.get('Location') ?? '').searchParams.get('state') ?? ''
    const cookie = start.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    const callback = await context.app.request(`https://cloud.test/v1/auth/github/callback?code=good-code&state=${state}`, { headers: { Cookie: cookie } })
    const code = new URL(callback.headers.get('Location') ?? '').searchParams.get('code') ?? ''
    const { token } = (await (await context.json('/v1/auth/app/exchange', { code, codeVerifier: verifier, name: 'Cotta on mac', clientId })).json()) as { token: string }
    return { token, key, clientId }
  }

  async function grantSetup(kids = ['g1']) {
    const signer = await createGrantSigner(grantKeySecret(kids))
    const context = setup(undefined, undefined, signer)
    return { context, signer: signer as GrantSigner }
  }

  const requestGrant = (context: ReturnType<typeof setup>, token: string, clientPublicKey: string) => context.json('/v1/auth/apps/grant', { clientPublicKey }, { Authorization: `Bearer ${token}` })

  it("signs a 12-hour grant for the signed-in app's own key, verifiable with the published key", async () => {
    const { context, signer } = await grantSetup(['g2', 'g1'])
    const { token, key, clientId } = await appWithKey(context)
    const response = await requestGrant(context, token, key.publicKey)
    expect(response.status).toBe(200)
    const { grant, expiresAtMs } = (await response.json()) as { grant: string; expiresAtMs: number }
    expect(expiresAtMs).toBe(context.now() + ACCESS_GRANT_TTL_MS)

    const parts = splitAccessGrant(grant)
    if (!parts) throw new Error('not a grant')
    const payload = accessGrantPayloadSchema.parse(JSON.parse(Buffer.from(parts.encodedPayload, 'base64url').toString('utf8')))
    const accountId = (context.db.raw.prepare('SELECT account_id FROM accounts').get() as { account_id: string }).account_id
    expect(payload).toEqual({ v: 1, kid: 'g2', accountId, clientId, clientPublicKey: key.publicKey, issuedAtMs: context.now(), expiresAtMs })
    // Both keys are published; the newest signs.
    expect(signer.keys().map((k) => k.kid)).toEqual(['g2', 'g1'])
    const published = signer.keys()[0]?.publicKey ?? ''
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: published }, format: 'jwk' })
    expect(verify(null, Buffer.from(accessGrantMessage(parts.encodedPayload)), publicKey, Buffer.from(parts.signature, 'base64url'))).toBe(true)
  })

  it('refuses another key, a browser session, an app signed in without a key, and a cloud without grant keys', async () => {
    const { context } = await grantSetup()
    const { token } = await appWithKey(context)
    expect(await (await requestGrant(context, token, machineKey().publicKey)).json()).toEqual({ error: 'client_key_mismatch' })

    const cookie = await signIn(context)
    const browser = await context.json('/v1/auth/apps/grant', { clientPublicKey: machineKey().publicKey }, { Cookie: cookie })
    expect(await browser.json()).toEqual({ error: 'app_session_required' })

    context.db.raw.prepare("UPDATE account_sessions SET client_id = NULL WHERE kind = 'app'").run()
    expect(await (await requestGrant(context, token, machineKey().publicKey)).json()).toEqual({ error: 'app_client_key_required' })

    const bare = setup()
    const app = await appWithKey(bare)
    expect((await requestGrant(bare, app.token, app.key.publicKey)).status).toBe(503)
  })

  it('gives machines their account, the grant keys and recent revocations, at registration and with heartbeats', async () => {
    const { context } = await grantSetup()
    const cookie = await signIn(context)
    const { response, key } = await register(context)
    const { registrationId, userCode } = (await response.json()) as { registrationId: string; userCode: string }
    const { machineId } = (await (await context.json('/v1/machines/registrations/approve', { userCode }, { Cookie: cookie })).json()) as { machineId: string }
    const accountId = (context.db.raw.prepare('SELECT account_id FROM accounts').get() as { account_id: string }).account_id
    const poll = (await (await context.json(`/v1/machines/registrations/${registrationId}/poll`, {})).json()) as { accountId: string; grantKeys: Array<{ kid: string }> }
    expect(poll.accountId).toBe(accountId)
    expect(poll.grantKeys.map((k) => k.kid)).toEqual(['g1'])

    const app = await appWithKey(context)
    const apps = (await (await context.app.request('https://cloud.test/v1/auth/apps', { headers: { Cookie: cookie } })).json()) as { apps: Array<{ id: string }> }
    const revokedAtMs = context.now()
    await context.app.request(`https://cloud.test/v1/auth/apps/${apps.apps[0]?.id}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })

    const beat = async () => {
      const body = JSON.stringify({ timestampMs: context.now(), version: '0.2.0', platform: 'darwin' })
      const response = await context.app.request(`https://cloud.test/v1/machines/${machineId}/heartbeat`, {
        method: 'POST',
        headers: { [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signed(key.privateKey, machineHeartbeatMessage(machineId, createHash('sha256').update(body).digest('hex'))) },
        body,
      })
      return (await response.json()) as { accountId: string; grantKeys: Array<{ kid: string }>; grantRevocations: unknown[] }
    }
    const reply = await beat()
    expect(reply.accountId).toBe(accountId)
    expect(reply.grantKeys.map((k) => k.kid)).toEqual(['g1'])
    expect(reply.grantRevocations).toEqual([{ clientId: app.clientId, revokedAtMs }])
    // Once every grant issued before it has expired, the revocation is no longer sent.
    context.advance(ACCESS_GRANT_TTL_MS)
    expect((await beat()).grantRevocations).toEqual([])
    // A machine removed from the account no longer has a registration to poll.
    expect((await context.app.request(`https://cloud.test/v1/machines/${machineId}`, { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json' } })).status).toBe(200)
    expect(await (await context.json(`/v1/machines/registrations/${registrationId}/poll`, {})).json()).toEqual({ status: 'expired' })
  })

  it('refuses a malformed key list', async () => {
    await expect(createGrantSigner('[{"kid":"g1"}]')).rejects.toThrow()
    expect(await createGrantSigner(undefined)).toBeNull()
  })
})
