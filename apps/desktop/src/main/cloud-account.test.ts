import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CloudAccountState } from '../shared/machines.js'
import { developmentSecretBox } from './client-identity.js'
import { CloudAccount } from './cloud-account.js'

const cloudUrl = 'https://cloud.test'

/** The cloud's side of an app sign-in: the browser lands on the loopback callback, the app exchanges the code. */
function fakeCloud(options: { deny?: boolean } = {}) {
  const codes = new Map<string, string>()
  const tokens = new Set<string>()
  let revoked = false
  const browser = async (url: string) => {
    const login = new URL(url)
    const redirect = new URL(login.searchParams.get('redirect') ?? '')
    redirect.searchParams.set('state', login.searchParams.get('state') ?? '')
    if (options.deny) redirect.searchParams.set('error', 'denied')
    else {
      const code = randomBytes(16).toString('base64url')
      codes.set(code, login.searchParams.get('challenge') ?? '')
      redirect.searchParams.set('code', code)
    }
    const response = await fetch(redirect)
    return { status: response.status, page: await response.text() }
  }
  const exchanges: Array<Record<string, unknown>> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const bearer = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? ''
    if (url.pathname === '/v1/auth/app/exchange') {
      const body = JSON.parse(String(init?.body))
      exchanges.push(body)
      const challenge = codes.get(body.code)
      codes.delete(body.code)
      if (!challenge || createHash('sha256').update(body.codeVerifier).digest('base64url') !== challenge) return json(401, { error: 'invalid_code' })
      const token = randomBytes(24).toString('base64url')
      tokens.add(token)
      return json(200, { token, expiresAtMs: Date.now() + 1000, account: { githubLogin: 'octo' } })
    }
    if (url.pathname === '/v1/machines') return revoked || !tokens.has(bearer) ? json(401, {}) : json(200, { machines: [] })
    if (url.pathname === '/v1/auth/logout') {
      tokens.delete(bearer)
      return json(200, { ok: true })
    }
    return json(404, {})
  }) as typeof fetch
  return { browser, fetch: fetchImpl, revoke: () => (revoked = true), tokens, exchanges }
}

function account(cloud: ReturnType<typeof fakeCloud>, file = join(mkdtempSync(join(tmpdir(), 'cotta-cloud-')), 'cloud-session.json'), clientId?: () => Promise<string>) {
  const visits: Array<Promise<{ status: number; page: string }>> = []
  const created = new CloudAccount({
    cloudUrl,
    file,
    box: developmentSecretBox,
    openExternal: (url) => visits.push(cloud.browser(url)),
    clientName: 'Cotta Desktop on test',
    clientId,
    fetch: cloud.fetch,
  })
  const states: CloudAccountState[] = []
  created.subscribe((state) => states.push(state))
  return { created, visits, states, file }
}

describe('CloudAccount', () => {
  it('names its client key at sign-in, so revoking the app on the web reaches the machines; signs in without it', async () => {
    const cloud = fakeCloud()
    await account(cloud, undefined, async () => 'c'.repeat(43)).created.signIn()
    await account(cloud, undefined, async () => Promise.reject(new Error('Keychain refused'))).created.signIn()
    expect(cloud.exchanges.map((body) => body.clientId)).toEqual(['c'.repeat(43), undefined])
    expect(cloud.tokens.size).toBe(2)
  })

  it('signs in through the browser and a loopback callback, keeps the token, and reads the machines with it', async () => {
    const cloud = fakeCloud()
    const { created, visits, states, file } = account(cloud)
    expect(await created.state()).toEqual({ status: 'signed_out', error: null })
    await created.signIn()
    expect((await visits[0])?.page).toContain('Signed in to Cotta')
    expect(await created.state()).toEqual({ status: 'signed_in', githubLogin: 'octo' })
    expect(states.map((state) => state.status)).toEqual(['signing_in', 'signed_in'])
    expect(await created.machines()).toEqual([])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ githubLogin: 'octo' })

    // A restart finds it signed in.
    const again = account(cloud, file)
    expect(await again.created.state()).toEqual({ status: 'signed_in', githubLogin: 'octo' })

    await again.created.signOut()
    expect(existsSync(file)).toBe(false)
    expect(cloud.tokens.size).toBe(0)
  })

  it('reports a sign-in cancelled in the browser, and signs out when the token is revoked', async () => {
    const denied = account(fakeCloud({ deny: true }))
    await denied.created.signIn()
    expect(await denied.created.state()).toEqual({ status: 'signed_out', error: 'Sign-in was cancelled in the browser.' })

    const cloud = fakeCloud()
    const { created } = account(cloud)
    await created.signIn()
    cloud.revoke()
    expect(await created.machines()).toBeNull()
    expect(await created.state()).toMatchObject({ status: 'signed_out' })
  })

  it('ignores other requests to its port, and gives up after the timeout', async () => {
    const cloud = fakeCloud()
    const file = join(mkdtempSync(join(tmpdir(), 'cotta-cloud-')), 'cloud-session.json')
    let loginUrl = ''
    const created = new CloudAccount({ cloudUrl, file, box: developmentSecretBox, openExternal: (url) => (loginUrl = url), clientName: 'Test', fetch: cloud.fetch, loginTimeoutMs: 300 })
    const done = created.signIn()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const redirect = new URL(new URL(loginUrl).searchParams.get('redirect') ?? '')
    redirect.searchParams.set('state', 'not-this-one')
    redirect.searchParams.set('code', 'x'.repeat(22))
    expect((await fetch(redirect)).status).toBe(404)
    await done
    expect(await created.state()).toEqual({ status: 'signed_out', error: 'Sign-in did not finish (timed_out).' })
  })
})
