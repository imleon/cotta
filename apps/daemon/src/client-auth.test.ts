import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAuth } from './auth.js'
import { ClientAuthenticator, verifyAccessGrant } from './client-auth.js'
import type { AccountTrust } from './cloud-registration.js'
import { clientKey, signChallenge, testCloud } from './grant-test-helpers.js'
import { keyFingerprint, loadOrCreateMachineIdentity, machineKeyPath, verifyEd25519 } from './machine-identity.js'
import { createTestApp } from './routes/project-routes-test-helpers.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-client-auth-'))
  roots.push(root)
  return root
}

describe('machine identity', () => {
  it('creates a private Ed25519 key once and reloads the same identity', async () => {
    const dir = join(await tempDir(), 'identity')

    const first = loadOrCreateMachineIdentity(dir)
    const second = loadOrCreateMachineIdentity(dir)

    expect(second.publicKey).toBe(first.publicKey)
    expect(first.fingerprint).toBe(keyFingerprint(first.publicKey))
    expect(first.fingerprint).toMatch(/^SHA256:[A-Za-z0-9_-]{43}$/)
    expect((await stat(machineKeyPath(dir))).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    const data = Buffer.from('hello')
    expect(verifyEd25519(first.publicKey, data, first.sign(data))).toBe(true)
    expect(verifyEd25519(first.publicKey, Buffer.from('other'), first.sign(data))).toBe(false)
  })

  it('refuses a key file that is not Ed25519 instead of replacing it', async () => {
    const dir = join(await tempDir(), 'identity')
    loadOrCreateMachineIdentity(dir)
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    await writeFile(machineKeyPath(dir), privateKey.export({ format: 'pem', type: 'pkcs8' }))

    expect(() => loadOrCreateMachineIdentity(dir)).toThrow('is not an Ed25519 key')
    expect(createPrivateKey(await import('node:fs').then((fs) => fs.readFileSync(machineKeyPath(dir)))).asymmetricKeyType).toBe('ec')
  })
})

describe('account access grants', () => {
  const now = 10_000_000

  it('accepts a grant the cloud signed for this account, unexpired and not revoked', () => {
    const cloud = testCloud()
    const key = clientKey()
    const result = verifyAccessGrant(cloud.grant(key, { now }), cloud.trust, now)
    expect(result).toEqual({ payload: expect.objectContaining({ accountId: 'acct_test', clientId: key.clientId, clientPublicKey: key.publicKey, issuedAtMs: now }) })
  })

  it('refuses grants from another key or tampered, for another account, expired or from the future, and on no account', () => {
    const cloud = testCloud()
    const key = clientKey()
    const refusal = (grant: string, trust: AccountTrust | null = cloud.trust) => {
      const result = verifyAccessGrant(grant, trust, now)
      return 'refusal' in result ? result.refusal : 'accepted'
    }
    expect(refusal(cloud.grant(key, { now, signingKey: generateKeyPairSync('ed25519').privateKey }))).toBe('grant_invalid')
    expect(refusal(cloud.grant(key, { now, kid: 'g9' }))).toBe('grant_invalid')
    const [payload, signature] = cloud.grant(key, { now }).split('.')
    const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()), accountId: 'acct_other' })).toString('base64url')
    expect(refusal(`${tampered}.${signature}`)).toBe('grant_invalid')
    expect(refusal('not-a-grant')).toBe('grant_invalid')
    // The key the grant names must be the key its client id stands for.
    expect(refusal(cloud.grant(key, { now, clientPublicKey: clientKey().publicKey }))).toBe('grant_invalid')
    expect(refusal(cloud.grant(key, { now, accountId: 'acct_other' }))).toBe('wrong_account')
    expect(refusal(cloud.grant(key, { issuedAtMs: now - 2000, expiresAtMs: now }))).toBe('grant_expired')
    expect(refusal(cloud.grant(key, { issuedAtMs: now + 10 * 60 * 1000 }))).toBe('grant_expired')
    expect(refusal(cloud.grant(key, { now }), null)).toBe('machine_not_registered')
  })

  it('refuses grants issued up to a revocation of their app, and accepts ones issued after it', () => {
    const cloud = testCloud()
    const key = clientKey()
    const trust: AccountTrust = { ...cloud.trust, grantRevocations: [{ clientId: key.clientId, revokedAtMs: now }] }
    const verdict = (issuedAtMs: number) => ('refusal' in verifyAccessGrant(cloud.grant(key, { issuedAtMs }), trust, now + 1) ? 'refused' : 'accepted')
    expect(verdict(now - 1)).toBe('refused')
    expect(verdict(now)).toBe('refused')
    expect(verdict(now + 1)).toBe('accepted')
  })
})

describe('client authentication over HTTP', () => {
  async function setup() {
    let current = 10_000_000
    const cloud = testCloud()
    let trust: AccountTrust | null = cloud.trust
    const machine = loadOrCreateMachineIdentity(join(await tempDir(), 'identity'))
    const authenticator = new ClientAuthenticator(
      () => trust,
      machine,
      () => current,
    )
    const app = createTestApp({}, undefined, {
      auth: createAuth({ clientAuthenticator: authenticator }),
      clientAuthenticator: authenticator,
    })
    const json = (path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    return {
      app,
      cloud,
      machine,
      json,
      now: () => current,
      advance: (ms: number) => {
        current += ms
      },
      setTrust: (next: AccountTrust | null) => {
        trust = next
      },
    }
  }

  async function openSession(context: Awaited<ReturnType<typeof setup>>, key = clientKey(), options: { grant?: string; machineFingerprint?: string } = {}) {
    const challenge = (await (await context.json('/api/v2/auth/challenge', { clientId: key.clientId })).json()) as { nonce: string }
    const signature = signChallenge(key, options.machineFingerprint ?? context.machine.fingerprint, challenge.nonce)
    return context.json('/api/v2/auth/session', { clientId: key.clientId, nonce: challenge.nonce, signature, grant: options.grant ?? context.cloud.grant(key, { now: context.now() }) })
  }

  it('admits an app of the account with its grant and a signed challenge, until the account revokes it', async () => {
    const context = await setup()
    const key = clientKey()
    expect((await context.app.request('/api/v2/projects')).status).toBe(401)

    const session = await openSession(context, key)
    expect(session.status).toBe(200)
    const { token, expiresAtMs } = (await session.json()) as { token: string; expiresAtMs: number }
    expect(expiresAtMs).toBe(context.now() + 12 * 60 * 60 * 1000)
    const authorized = { headers: { Authorization: `Bearer ${token}` } }
    expect((await context.app.request('/api/v2/projects', authorized)).status).toBe(200)
    expect(await (await context.app.request('/api/v2/auth/session', authorized)).json()).toMatchObject({ client: { clientId: key.clientId }, accountId: 'acct_test' })

    // The heartbeat brings a revocation of this app: its session ends at once, and its old grant opens no new one.
    context.advance(1000)
    context.setTrust({ ...context.cloud.trust, grantRevocations: [{ clientId: key.clientId, revokedAtMs: context.now() }] })
    const refused = await context.app.request('/api/v2/projects', authorized)
    expect(refused.status).toBe(401)
    expect(await refused.json()).toMatchObject({ error: { code: 'access_revoked' } })
    const stale = await openSession(context, key, { grant: context.cloud.grant(key, { issuedAtMs: context.now() - 1000 }) })
    expect(await stale.json()).toMatchObject({ error: { code: 'grant_revoked' } })
    // Signed in again, the app has a newer grant.
    context.advance(1000)
    expect((await openSession(context, key)).status).toBe(200)
  })

  it('admits no one once the machine leaves its account, and ends open sessions', async () => {
    const context = await setup()
    const { token } = (await (await openSession(context)).json()) as { token: string }
    context.setTrust(null)
    expect(await (await context.app.request('/api/v2/projects', { headers: { Authorization: `Bearer ${token}` } })).json()).toMatchObject({ error: { code: 'access_revoked' } })
    const challenge = await context.json('/api/v2/auth/challenge', { clientId: clientKey().clientId })
    expect(challenge.status).toBe(403)
    expect(await challenge.json()).toMatchObject({ error: { code: 'machine_not_registered' } })
  })

  it('ends a session with its grant, and says so: the app opens a new one', async () => {
    const context = await setup()
    const key = clientKey()
    const { token } = (await (await openSession(context, key, { grant: context.cloud.grant(key, { issuedAtMs: context.now(), expiresAtMs: context.now() + 60_000 }) })).json()) as { token: string }
    context.advance(60_000)
    expect(await (await context.app.request('/api/v2/projects', { headers: { Authorization: `Bearer ${token}` } })).json()).toMatchObject({ error: { code: 'session_expired' } })
  })

  it("rejects signatures bound to another machine, another app's grant, replayed nonces and unknown tokens", async () => {
    const context = await setup()
    const key = clientKey()
    expect((await openSession(context, key, { machineFingerprint: 'SHA256:another-machine' })).status).toBe(401)
    // A grant intercepted from another app is useless without that app's key.
    const other = clientKey()
    const theirs = await openSession(context, key, { grant: context.cloud.grant(other, { now: context.now() }) })
    expect(await theirs.json()).toMatchObject({ error: { code: 'client_authentication_failed' } })

    const challenge = (await (await context.json('/api/v2/auth/challenge', { clientId: key.clientId })).json()) as { nonce: string }
    const body = {
      clientId: key.clientId,
      nonce: challenge.nonce,
      signature: signChallenge(key, context.machine.fingerprint, challenge.nonce),
      grant: context.cloud.grant(key, { now: context.now() }),
    }
    expect((await context.json('/api/v2/auth/session', body)).status).toBe(200)
    expect((await context.json('/api/v2/auth/session', body)).status).toBe(401)
    expect(await (await context.app.request('/api/v2/projects', { headers: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz' } })).json()).toMatchObject({ error: { code: 'session_expired' } })
    expect(await (await context.app.request('/api/v2/projects')).json()).toMatchObject({ error: { code: 'unauthorized' } })
  })
})
