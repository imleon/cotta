import {
  ACCESS_GRANT_TTL_MS,
  type AppConnection,
  type AppSession,
  accessGrantRequestSchema,
  appConnectionsRequestSchema,
  appLoginExchangeRequestSchema,
  appLoginQuerySchema,
  type BrowserSession,
  CLOUD_SIGNATURE_MAX_SKEW_MS,
  type CloudMachine,
  compareVersions,
  type GrantRevocation,
  isLoopbackCallback,
  MACHINE_HEARTBEAT_SIGNATURE_HEADER,
  MACHINE_ONLINE_WINDOW_MS,
  MACHINE_UPDATE_WINDOW_MS,
  MAX_GRANT_REVOCATIONS,
  type MachineAddress,
  machineAddressSchema,
  machineHeartbeatMessage,
  machineHeartbeatRequestSchema,
  machineRegistrationMessage,
  machineRegistrationRequestSchema,
  machineRenameRequestSchema,
  RELEASE_VERSION_PATTERN,
} from '@cotta/shared/cloud-protocol'
import { type Context, Hono, type Next } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import { formatUserCode, keyFingerprint, keyId, newUserCode, normalizeUserCode, randomToken, sha256Base64Url, sha256Hex, verifyEd25519 } from './crypto.js'
import type { GitHubClient } from './github.js'
import type { GrantSigner } from './grants.js'

/** The slice of the D1 API the backend uses; satisfied by a real D1 binding and by the test adapter. */
export type Database = {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
      run(): Promise<{ meta: { changes: number } }>
    }
  }
}

const SESSION_COOKIE = 'cotta_cloud_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const REGISTRATION_TTL_MS = 15 * 60 * 1000
const REGISTRATION_POLL_INTERVAL_MS = 3000

const OAUTH_STATE_COOKIE = 'cotta_cloud_oauth'
const OAUTH_STATE_TTL_S = 10 * 60

/** App sessions last this long since the app last used them. */
const APP_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000
/** How often an app session's last use (and expiry) is written, at most. */
const SESSION_TOUCH_MS = 60 * 60 * 1000
const APP_LOGIN_CODE_TTL_MS = 2 * 60 * 1000
/** An app reports its connections every minute while it runs: older than this, it is taken to be gone. */
const APP_CONNECTIONS_FRESH_MS = 3 * 60 * 1000

/** What the sign-in started with, kept in a cookie bound to this browser until GitHub sends it back. */
const oauthStateSchema = z.object({
  state: z.string().min(1),
  returnPath: z.string(),
  app: z.object({ redirect: z.string(), state: z.string(), challenge: z.string() }).optional(),
})
type OAuthState = z.infer<typeof oauthStateSchema>

function encodeOAuthState(value: OAuthState): string {
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function decodeOAuthState(value: string | undefined): OAuthState | null {
  if (!value) return null
  try {
    return oauthStateSchema.parse(JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/'))))
  } catch {
    return null
  }
}

/** The app's loopback callback with `params` (its own state among them). */
function appCallback(redirect: string, params: Record<string, string>): string {
  const url = new URL(redirect)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return url.toString()
}

function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(header ?? '')
  return match?.[1] ?? null
}

/** A same-origin path to return to after sign-in; anything else (absolute, protocol-relative, odd) becomes `/`. */
export function safeReturnPath(value: string | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\') || [...value].some((character) => character.charCodeAt(0) < 0x20)) return '/'
  return value
}

function withQuery(path: string, key: string, value: string): string {
  const url = new URL(path, 'https://cloud.invalid')
  url.searchParams.set(key, value)
  return `${url.pathname}${url.search}${url.hash}`
}

function callbackUrl(c: Context): string {
  return `${new URL(c.req.url).origin}/v1/auth/github/callback`
}

/** "Chrome on macOS", from a User-Agent: enough to tell one's own browsers apart in the list. */
export function browserName(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : null
  return os ? `${browser} on ${os}` : browser
}

type Account = { accountId: string; githubId: number; githubLogin: string; tokenHash: string }
type Env = { Variables: { account: Account } }

export type CloudAppOptions = {
  db: Database
  github: GitHubClient
  now?: () => number
  /** The newest Cotta release (without the `v`), for the directory's update hint; null when unknown. */
  latestVersion?: () => Promise<string | null>
  /** Signs account access grants; without one the cloud issues none (`grants_unavailable`). */
  grantSigner?: GrantSigner | null
}

const loginPollSchema = z.strictObject({ flowId: z.string().min(1).max(128) })
const approveSchema = z.strictObject({ userCode: z.string().min(1).max(32) })

export function createCloudApp(options: CloudAppOptions): Hono<Env> {
  const { db, github } = options
  const now = options.now ?? Date.now
  const app = new Hono<Env>()

  /** The browser's cookie session, or an app's bearer token; each only ever matches its own kind of session. */
  async function accountFromSession(c: Context<Env>): Promise<Account | null> {
    const bearer = bearerToken(c.req.header('Authorization'))
    const token = bearer ?? getCookie(c, SESSION_COOKIE)
    if (!token) return null
    const tokenHash = await sha256Hex(token)
    const current = now()
    const row = await db
      .prepare(
        `SELECT a.account_id, a.github_id, a.github_login, s.last_used_at_ms FROM account_sessions s JOIN accounts a ON a.account_id = s.account_id
         WHERE s.token_hash = ? AND s.expires_at_ms > ? AND s.kind = ?`,
      )
      .bind(tokenHash, current, bearer ? 'app' : 'browser')
      .first<{ account_id: string; github_id: number; github_login: string; last_used_at_ms: number | null }>()
    if (!row) return null
    // When it was last used, written at most hourly. App sessions also stay alive while used: their expiry slides.
    if (row.last_used_at_ms === null || current - row.last_used_at_ms >= SESSION_TOUCH_MS) {
      if (bearer)
        await db
          .prepare('UPDATE account_sessions SET last_used_at_ms = ?, expires_at_ms = ? WHERE token_hash = ?')
          .bind(current, current + APP_SESSION_TTL_MS, tokenHash)
          .run()
      else await db.prepare('UPDATE account_sessions SET last_used_at_ms = ? WHERE token_hash = ?').bind(current, tokenHash).run()
    }
    return { accountId: row.account_id, githubId: row.github_id, githubLogin: row.github_login, tokenHash }
  }

  async function upsertAccount(user: { id: number; login: string }): Promise<string> {
    const current = now()
    await db
      .prepare(
        `INSERT INTO accounts (account_id, github_id, github_login, created_at_ms, last_login_at_ms) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (github_id) DO UPDATE SET github_login = excluded.github_login, last_login_at_ms = excluded.last_login_at_ms`,
      )
      .bind(`acct_${randomToken(16)}`, user.id, user.login, current, current)
      .run()
    const account = await db.prepare('SELECT account_id FROM accounts WHERE github_id = ?').bind(user.id).first<{ account_id: string }>()
    if (!account) throw new Error('account upsert failed')
    return account.account_id
  }

  /** Signs `user` in: their account (created on first login) and a new session cookie. */
  async function startSession(c: Context<Env>, user: { id: number; login: string }): Promise<string> {
    const current = now()
    const accountId = await upsertAccount(user)
    const token = randomToken()
    await db.prepare('DELETE FROM account_sessions WHERE expires_at_ms <= ?').bind(current).run()
    await db
      .prepare(
        `INSERT INTO account_sessions (token_hash, account_id, created_at_ms, expires_at_ms, kind, session_id, client_name, last_used_at_ms)
         VALUES (?, ?, ?, ?, 'browser', ?, ?, ?)`,
      )
      .bind(await sha256Hex(token), accountId, current, current + SESSION_TTL_MS, `web_${randomToken(12)}`, browserName(c.req.header('User-Agent')), current)
      .run()
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000, secure: new URL(c.req.url).protocol === 'https:' })
    return accountId
  }

  /** Signed-in account required. State-changing requests must be JSON, which a cross-site form cannot send. */
  const requireAccount = async (c: Context<Env>, next: Next) => {
    const account = await accountFromSession(c)
    if (!account) return c.json({ error: 'unauthorized' }, 401)
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !c.req.header('Content-Type')?.startsWith('application/json')) return c.json({ error: 'json_required' }, 415)
    c.set('account', account)
    await next()
  }

  /** Has every machine of the account refuse a client key's grants issued until now (at their next heartbeat). */
  async function revokeClient(accountId: string, clientId: string): Promise<void> {
    await db.prepare('INSERT INTO client_revocations (account_id, client_id, created_at_ms) VALUES (?, ?, ?)').bind(accountId, clientId, now()).run()
  }

  /**
   * What a machine of the account needs to admit the account's apps: the account it belongs to, the grant keys, and the
   * apps revoked recently enough that grants issued before the revocation may not have expired yet.
   */
  async function machineTrust(accountId: string): Promise<{ accountId: string; grantKeys: ReturnType<GrantSigner['keys']>; grantRevocations: GrantRevocation[] }> {
    const { results } = await db
      .prepare(
        `SELECT client_id, MAX(created_at_ms) AS revoked_at_ms FROM client_revocations
         WHERE account_id = ? AND created_at_ms > ? GROUP BY client_id ORDER BY revoked_at_ms DESC LIMIT ?`,
      )
      .bind(accountId, now() - ACCESS_GRANT_TTL_MS, MAX_GRANT_REVOCATIONS)
      .all<{ client_id: string; revoked_at_ms: number }>()
    return {
      accountId,
      grantKeys: options.grantSigner?.keys() ?? [],
      grantRevocations: results.map((row) => ({ clientId: row.client_id, revokedAtMs: row.revoked_at_ms })),
    }
  }

  /** Whether a listener the machine reports is one a removal asked for: on that interface, added no later than it. */
  const coveredBy = (address: MachineAddress, removal: { interface: string; requested_at_ms: number }) =>
    address.interface === removal.interface && (address.addedAtMs === undefined || address.addedAtMs <= removal.requested_at_ms)

  /**
   * The listener removals still to be carried out, given what the machine reports now. A removal is done, and forgotten,
   * once no listener it covers is reported: the machine stopped listening there, or listens there again since.
   */
  async function pendingListenerRemovals(machineId: string, addresses: readonly MachineAddress[]): Promise<Array<{ interface: string; requestedAtMs: number }>> {
    const { results } = await db.prepare('SELECT interface, requested_at_ms FROM machine_listener_removals WHERE machine_id = ?').bind(machineId).all<{ interface: string; requested_at_ms: number }>()
    const pending: Array<{ interface: string; requestedAtMs: number }> = []
    for (const removal of results) {
      if (addresses.some((address) => coveredBy(address, removal))) pending.push({ interface: removal.interface, requestedAtMs: removal.requested_at_ms })
      else await db.prepare('DELETE FROM machine_listener_removals WHERE machine_id = ? AND interface = ?').bind(machineId, removal.interface).run()
    }
    return pending
  }

  /**
   * The update to send a machine running `version`: the one the account asked for, until the machine runs it (then it is
   * forgotten) or the request is older than the window (then it stays, as stalled, until asked again).
   */
  async function pendingUpdate(machineId: string, version: string, current: number): Promise<{ version: string; requestedAtMs: number } | null> {
    const row = await db
      .prepare('SELECT update_version, update_requested_at_ms FROM machines WHERE machine_id = ?')
      .bind(machineId)
      .first<{ update_version: string | null; update_requested_at_ms: number | null }>()
    if (!row?.update_version || row.update_requested_at_ms === null) return null
    if (compareVersions(version, row.update_version) >= 0) {
      await db.prepare('UPDATE machines SET update_version = NULL, update_requested_at_ms = NULL WHERE machine_id = ?').bind(machineId).run()
      return null
    }
    return current - row.update_requested_at_ms < MACHINE_UPDATE_WINDOW_MS ? { version: row.update_version, requestedAtMs: row.update_requested_at_ms } : null
  }

  app.onError((error, c) => {
    console.error('cloud: request failed', error)
    return c.json({ error: 'internal_server_error' }, 500)
  })

  app.get('/v1/health', (c) => c.json({ ok: true }))

  // ---- Account login (GitHub device flow; the cloud talks to GitHub, the browser only shows the code) ----

  app.post('/v1/auth/github/start', async (c) => {
    const flow = await github.startDeviceFlow()
    const flowId = randomToken()
    const start = now()
    await db
      .prepare('INSERT INTO login_flows (flow_id, device_code, interval_ms, next_poll_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)')
      .bind(flowId, flow.deviceCode, flow.intervalS * 1000, start, start + flow.expiresInS * 1000)
      .run()
    return c.json({ flowId, userCode: flow.userCode, verificationUri: flow.verificationUri, expiresAtMs: start + flow.expiresInS * 1000, pollIntervalMs: flow.intervalS * 1000 })
  })

  app.post('/v1/auth/github/poll', async (c) => {
    const parsed = loginPollSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_poll_request' }, 400)
    const flow = await db
      .prepare('SELECT device_code, interval_ms, next_poll_at_ms, expires_at_ms FROM login_flows WHERE flow_id = ?')
      .bind(parsed.data.flowId)
      .first<{ device_code: string; interval_ms: number; next_poll_at_ms: number; expires_at_ms: number }>()
    const current = now()
    if (!flow || flow.expires_at_ms <= current) return c.json({ status: 'expired' })
    // GitHub penalizes polling faster than the interval; answer from our side instead of forwarding early polls.
    if (current < flow.next_poll_at_ms) return c.json({ status: 'pending' })
    const result = await github.pollToken(flow.device_code)
    if (result.status === 'pending' || result.status === 'slow_down') {
      const intervalMs = result.status === 'slow_down' ? result.intervalS * 1000 : flow.interval_ms
      await db
        .prepare('UPDATE login_flows SET interval_ms = ?, next_poll_at_ms = ? WHERE flow_id = ?')
        .bind(intervalMs, current + intervalMs, parsed.data.flowId)
        .run()
      return c.json({ status: 'pending' })
    }
    await db.prepare('DELETE FROM login_flows WHERE flow_id = ?').bind(parsed.data.flowId).run()
    if (result.status !== 'approved') return c.json({ status: result.status })
    const user = await github.user(result.accessToken)
    await startSession(c, user)
    return c.json({ status: 'approved', account: { githubLogin: user.login } })
  })

  // ---- Browser sign-in (GitHub OAuth web flow; needs the app's client secret) ----

  app.get('/v1/auth/config', (c) => c.json({ webLogin: Boolean(github.web) }))

  app.get('/v1/auth/github/login', (c) => {
    if (!github.web) return c.json({ error: 'web_login_unavailable' }, 404)
    const state = randomToken()
    const secure = new URL(c.req.url).protocol === 'https:'
    // An app signing in: it waits on a loopback callback, and only there is the browser sent back.
    let appLogin: OAuthState['app']
    if (c.req.query('client') === 'app') {
      const redirect = c.req.query('redirect') ?? ''
      const query = appLoginQuerySchema.safeParse({ state: c.req.query('state'), challenge: c.req.query('challenge') })
      if (!isLoopbackCallback(redirect) || !query.success) return c.json({ error: 'invalid_app_login' }, 400)
      appLogin = { redirect, ...query.data }
    }
    // The state binds the callback to this browser; the return path is ours, never an absolute URL.
    setCookie(c, OAUTH_STATE_COOKIE, encodeOAuthState({ state, returnPath: safeReturnPath(c.req.query('return')), app: appLogin }), {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/v1/auth/github',
      maxAge: OAUTH_STATE_TTL_S,
      secure,
    })
    return c.redirect(github.web.authorizeUrl({ redirectUri: callbackUrl(c), state }), 302)
  })

  app.get('/v1/auth/github/callback', async (c) => {
    if (!github.web) return c.json({ error: 'web_login_unavailable' }, 404)
    const stored = decodeOAuthState(getCookie(c, OAUTH_STATE_COOKIE))
    deleteCookie(c, OAUTH_STATE_COOKIE, { path: '/v1/auth/github' })
    const returnPath = safeReturnPath(stored?.returnPath)
    const appLogin = stored?.app
    const failed = (reason: string) => c.redirect(appLogin ? appCallback(appLogin.redirect, { error: reason, state: appLogin.state }) : withQuery(returnPath, 'login_error', reason), 302)
    // Without this browser's state there is no telling where it came from: only the site itself, never a loopback.
    if (!stored || c.req.query('state') !== stored.state) return c.redirect(withQuery('/', 'login_error', 'state_mismatch'), 302)
    const code = c.req.query('code')
    if (!code) return failed(c.req.query('error') === 'access_denied' ? 'denied' : 'no_code')
    const accessToken = await github.web.exchangeCode({ code, redirectUri: callbackUrl(c) })
    if (!accessToken) return failed('code_rejected')
    const accountId = await startSession(c, await github.user(accessToken))
    if (!appLogin) return c.redirect(returnPath, 302)
    const appCode = randomToken()
    const current = now()
    await db.prepare('DELETE FROM app_login_codes WHERE expires_at_ms <= ?').bind(current).run()
    await db
      .prepare('INSERT INTO app_login_codes (code_hash, account_id, code_challenge, expires_at_ms) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(appCode), accountId, appLogin.challenge, current + APP_LOGIN_CODE_TTL_MS)
      .run()
    return c.redirect(appCallback(appLogin.redirect, { code: appCode, state: appLogin.state }), 302)
  })

  // The app trades the one-time code from its loopback callback, with the PKCE verifier only it holds, for a token.
  app.post('/v1/auth/app/exchange', async (c) => {
    const parsed = appLoginExchangeRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_exchange_request' }, 400)
    const codeHash = await sha256Hex(parsed.data.code)
    const row = await db
      .prepare('SELECT a.account_id, a.github_login, l.code_challenge, l.expires_at_ms FROM app_login_codes l JOIN accounts a ON a.account_id = l.account_id WHERE l.code_hash = ?')
      .bind(codeHash)
      .first<{ account_id: string; github_login: string; code_challenge: string; expires_at_ms: number }>()
    // Single use, whether or not this attempt succeeds.
    const consumed = await db.prepare('DELETE FROM app_login_codes WHERE code_hash = ?').bind(codeHash).run()
    const current = now()
    if (!row || !consumed.meta.changes || row.expires_at_ms <= current || (await sha256Base64Url(parsed.data.codeVerifier)) !== row.code_challenge) return c.json({ error: 'invalid_code' }, 401)
    const token = randomToken()
    await db.prepare('DELETE FROM account_sessions WHERE expires_at_ms <= ?').bind(current).run()
    await db
      .prepare(
        `INSERT INTO account_sessions (token_hash, account_id, created_at_ms, expires_at_ms, kind, session_id, client_name, last_used_at_ms, client_id)
         VALUES (?, ?, ?, ?, 'app', ?, ?, ?, ?)`,
      )
      .bind(await sha256Hex(token), row.account_id, current, current + APP_SESSION_TTL_MS, `app_${randomToken(12)}`, parsed.data.name, current, parsed.data.clientId ?? null)
      .run()
    return c.json({ token, expiresAtMs: current + APP_SESSION_TTL_MS, account: { githubLogin: row.github_login } })
  })

  // ---- Signed-in apps (listed and revoked from the web) ----

  app.get('/v1/auth/apps', requireAccount, async (c) => {
    const account = c.get('account')
    const { results } = await db
      .prepare(
        `SELECT session_id, client_name, client_id, created_at_ms, last_used_at_ms, token_hash FROM account_sessions
         WHERE account_id = ? AND kind = 'app' AND expires_at_ms > ? ORDER BY created_at_ms`,
      )
      .bind(account.accountId, now())
      .all<{ session_id: string; client_name: string | null; client_id: string | null; created_at_ms: number; last_used_at_ms: number | null; token_hash: string }>()
    const current = now()
    const { results: rows } = await db
      .prepare('SELECT client_id, machine_id, connected, reported_at_ms, last_connected_at_ms FROM app_connections WHERE account_id = ? ORDER BY machine_id')
      .bind(account.accountId)
      .all<{ client_id: string; machine_id: string; connected: number; reported_at_ms: number; last_connected_at_ms: number | null }>()
    const connections = (clientId: string | null): AppConnection[] =>
      rows
        .filter((row) => clientId !== null && row.client_id === clientId)
        .map((row) => ({
          machineId: row.machine_id,
          connected: row.connected === 1 && current - row.reported_at_ms < APP_CONNECTIONS_FRESH_MS,
          lastConnectedAtMs: row.last_connected_at_ms,
          reportedAtMs: row.reported_at_ms,
        }))
    const apps: AppSession[] = results.map((row) => ({
      id: row.session_id,
      name: row.client_name ?? 'App',
      clientId: row.client_id,
      createdAtMs: row.created_at_ms,
      lastUsedAtMs: row.last_used_at_ms,
      current: row.token_hash === account.tokenHash,
      connections: connections(row.client_id),
    }))
    return c.json({ apps })
  })

  // The signed-in app reports which of the account's machines it reaches, and whether it is connected now (the cloud
  // can't see that: apps connect to machines directly). The list replaces the last one; machines not on the account are
  // skipped.
  app.put('/v1/auth/apps/current/connections', requireAccount, async (c) => {
    const parsed = appConnectionsRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_connections' }, 400)
    const account = c.get('account')
    const session = await db.prepare("SELECT client_id FROM account_sessions WHERE token_hash = ? AND kind = 'app'").bind(account.tokenHash).first<{ client_id: string | null }>()
    if (!session?.client_id) return c.json({ error: 'app_session_required' }, 403)
    const clientId = session.client_id
    const { results: owned } = await db.prepare('SELECT machine_id FROM machines WHERE account_id = ?').bind(account.accountId).all<{ machine_id: string }>()
    const machineIds = new Set(owned.map((row) => row.machine_id))
    const connections = parsed.data.connections.filter((connection) => machineIds.has(connection.machineId))
    const current = now()
    await db
      .prepare(`DELETE FROM app_connections WHERE account_id = ? AND client_id = ?${connections.length ? ` AND machine_id NOT IN (${connections.map(() => '?').join(', ')})` : ''}`)
      .bind(account.accountId, clientId, ...connections.map((connection) => connection.machineId))
      .run()
    for (const connection of connections)
      await db
        .prepare(
          `INSERT INTO app_connections (account_id, client_id, machine_id, connected, reported_at_ms, last_connected_at_ms) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (account_id, client_id, machine_id) DO UPDATE SET connected = excluded.connected, reported_at_ms = excluded.reported_at_ms,
             last_connected_at_ms = COALESCE(excluded.last_connected_at_ms, app_connections.last_connected_at_ms)`,
        )
        .bind(account.accountId, clientId, connection.machineId, connection.connected ? 1 : 0, current, connection.connected ? current : null)
        .run()
    return c.json({ ok: true, accepted: connections.length })
  })

  // An account access grant for the signed-in app's client key: any machine of the account admits the app with it (and a
  // signature by that key). Only the key the app signed in with: a stolen app token can't get a grant for another key.
  app.post('/v1/auth/apps/grant', requireAccount, async (c) => {
    const parsed = accessGrantRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_grant_request' }, 400)
    if (!options.grantSigner) return c.json({ error: 'grants_unavailable' }, 503)
    const account = c.get('account')
    const session = await db.prepare("SELECT client_id FROM account_sessions WHERE token_hash = ? AND kind = 'app'").bind(account.tokenHash).first<{ client_id: string | null }>()
    if (!session) return c.json({ error: 'app_session_required' }, 403)
    if (!session.client_id) return c.json({ error: 'app_client_key_required' }, 403)
    const clientId = await keyId(parsed.data.clientPublicKey)
    if (clientId !== session.client_id) return c.json({ error: 'client_key_mismatch' }, 403)
    const issuedAtMs = now()
    const expiresAtMs = issuedAtMs + ACCESS_GRANT_TTL_MS
    const grant = await options.grantSigner.sign({ accountId: account.accountId, clientId, clientPublicKey: parsed.data.clientPublicKey, issuedAtMs, expiresAtMs })
    return c.json({ grant, expiresAtMs })
  })

  // Takes the app's access to the account away: signs it out (every sign-in of the same key: an app signed in more than
  // once is still one app), and has every machine of the account refuse the grants it still holds.
  app.delete('/v1/auth/apps/:id', requireAccount, async (c) => {
    const accountId = c.get('account').accountId
    const session = await db
      .prepare("SELECT client_id FROM account_sessions WHERE session_id = ? AND account_id = ? AND kind = 'app'")
      .bind(c.req.param('id'), accountId)
      .first<{ client_id: string | null }>()
    if (!session) return c.json({ error: 'app_not_found' }, 404)
    if (session.client_id) await revokeClient(accountId, session.client_id)
    await db
      .prepare(`DELETE FROM account_sessions WHERE account_id = ? AND kind = 'app' AND (session_id = ?${session.client_id ? ' OR client_id = ?' : ''})`)
      .bind(accountId, c.req.param('id'), ...(session.client_id ? [session.client_id] : []))
      .run()
    return c.json({ ok: true })
  })

  app.get('/v1/auth/browsers', requireAccount, async (c) => {
    const account = c.get('account')
    const { results } = await db
      .prepare(
        `SELECT session_id, client_name, created_at_ms, last_used_at_ms, token_hash FROM account_sessions
         WHERE account_id = ? AND kind = 'browser' AND expires_at_ms > ? ORDER BY created_at_ms`,
      )
      .bind(account.accountId, now())
      .all<{ session_id: string | null; client_name: string | null; created_at_ms: number; last_used_at_ms: number | null; token_hash: string }>()
    const browsers: BrowserSession[] = results
      .filter((row) => row.session_id)
      .map((row) => ({
        id: row.session_id as string,
        name: row.client_name ?? 'Browser',
        createdAtMs: row.created_at_ms,
        lastUsedAtMs: row.last_used_at_ms,
        current: row.token_hash === account.tokenHash,
      }))
    return c.json({ browsers })
  })

  app.delete('/v1/auth/browsers/:id', requireAccount, async (c) => {
    const removed = await db.prepare("DELETE FROM account_sessions WHERE session_id = ? AND account_id = ? AND kind = 'browser'").bind(c.req.param('id'), c.get('account').accountId).run()
    return removed.meta.changes ? c.json({ ok: true }) : c.json({ error: 'browser_not_found' }, 404)
  })

  app.get('/v1/auth/session', async (c) => {
    const account = await accountFromSession(c)
    return account ? c.json({ account: { githubLogin: account.githubLogin } }) : c.json({ error: 'unauthorized' }, 401)
  })

  // Signs out the browser, or with a bearer token that app.
  app.post('/v1/auth/logout', async (c) => {
    const bearer = bearerToken(c.req.header('Authorization'))
    const token = bearer ?? getCookie(c, SESSION_COOKIE)
    if (token)
      await db
        .prepare('DELETE FROM account_sessions WHERE token_hash = ?')
        .bind(await sha256Hex(token))
        .run()
    if (!bearer) deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })

  // ---- Machine registration (device code: the daemon starts it, a signed-in browser approves it) ----

  app.post('/v1/machines/registrations', async (c) => {
    const parsed = machineRegistrationRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_registration_request' }, 400)
    const request = parsed.data
    const current = now()
    if (Math.abs(current - request.timestampMs) > CLOUD_SIGNATURE_MAX_SKEW_MS) return c.json({ error: 'stale_signature' }, 400)
    if (!(await verifyEd25519(request.publicKey, machineRegistrationMessage(request.publicKey, request.timestampMs), request.signature))) return c.json({ error: 'invalid_signature' }, 401)
    if (await db.prepare('SELECT 1 AS found FROM machines WHERE public_key = ?').bind(request.publicKey).first()) return c.json({ error: 'machine_already_registered' }, 409)
    await db.prepare('DELETE FROM machine_registrations WHERE expires_at_ms <= ? AND machine_id IS NULL').bind(current).run()
    const registrationId = randomToken()
    for (;;) {
      const userCode = newUserCode()
      const inserted = await db
        .prepare(
          `INSERT INTO machine_registrations (registration_id, user_code, public_key, name, platform, os_user, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_code) DO NOTHING`,
        )
        .bind(registrationId, userCode, request.publicKey, request.name, request.platform, request.user ?? null, current, current + REGISTRATION_TTL_MS)
        .run()
      if (!inserted.meta.changes) continue
      const origin = new URL(c.req.url).origin
      return c.json(
        {
          registrationId,
          userCode: formatUserCode(userCode),
          verificationUrl: `${origin}/activate?code=${formatUserCode(userCode)}`,
          expiresAtMs: current + REGISTRATION_TTL_MS,
          pollIntervalMs: REGISTRATION_POLL_INTERVAL_MS,
        },
        201,
      )
    }
  })

  // The registration id is a 256-bit secret only the daemon received, so holding it is enough to poll.
  app.post('/v1/machines/registrations/:registrationId/poll', async (c) => {
    const row = await db
      .prepare('SELECT expires_at_ms, machine_id FROM machine_registrations WHERE registration_id = ?')
      .bind(c.req.param('registrationId'))
      .first<{ expires_at_ms: number; machine_id: string | null }>()
    if (row?.machine_id) {
      const machine = await db.prepare('SELECT account_id FROM machines WHERE machine_id = ?').bind(row.machine_id).first<{ account_id: string }>()
      // Removed from the account since: the registration no longer stands.
      if (!machine) return c.json({ status: 'expired' })
      const trust = await machineTrust(machine.account_id)
      return c.json({ status: 'approved', machineId: row.machine_id, accountId: trust.accountId, grantKeys: trust.grantKeys })
    }
    if (!row || row.expires_at_ms <= now()) return c.json({ status: 'expired' })
    return c.json({ status: 'pending' })
  })

  app.get('/v1/machines/registrations/lookup/:userCode', requireAccount, async (c) => {
    const row = await db
      .prepare('SELECT public_key, name, platform, os_user, expires_at_ms, machine_id FROM machine_registrations WHERE user_code = ?')
      .bind(normalizeUserCode(c.req.param('userCode') ?? ''))
      .first<{ public_key: string; name: string; platform: string; os_user: string | null; expires_at_ms: number; machine_id: string | null }>()
    if (!row || (row.machine_id === null && row.expires_at_ms <= now())) return c.json({ error: 'registration_not_found' }, 404)
    return c.json({
      name: row.name,
      platform: row.platform,
      user: row.os_user,
      fingerprint: await keyFingerprint(row.public_key),
      status: row.machine_id ? 'approved' : 'pending',
      expiresAtMs: row.expires_at_ms,
    })
  })

  app.post('/v1/machines/registrations/approve', requireAccount, async (c) => {
    const parsed = approveSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_approve_request' }, 400)
    const account = c.get('account')
    const current = now()
    const registration = await db
      .prepare('SELECT registration_id, public_key, name, platform, os_user, expires_at_ms, machine_id FROM machine_registrations WHERE user_code = ?')
      .bind(normalizeUserCode(parsed.data.userCode))
      .first<{ registration_id: string; public_key: string; name: string; platform: string; os_user: string | null; expires_at_ms: number; machine_id: string | null }>()
    if (!registration || (registration.machine_id === null && registration.expires_at_ms <= current)) return c.json({ error: 'registration_not_found' }, 404)
    if (registration.machine_id) {
      const owner = await db.prepare('SELECT account_id FROM machines WHERE machine_id = ?').bind(registration.machine_id).first<{ account_id: string }>()
      return owner?.account_id === account.accountId ? c.json({ machineId: registration.machine_id }) : c.json({ error: 'registration_not_found' }, 404)
    }
    const machineId = `m_${randomToken(16)}`
    const inserted = await db
      .prepare(
        `INSERT INTO machines (machine_id, account_id, public_key, name, platform, os_user, registered_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (public_key) DO NOTHING`,
      )
      .bind(machineId, account.accountId, registration.public_key, registration.name, registration.platform, registration.os_user, current)
      .run()
    if (!inserted.meta.changes) return c.json({ error: 'machine_already_registered' }, 409)
    await db.prepare('UPDATE machine_registrations SET machine_id = ? WHERE registration_id = ?').bind(machineId, registration.registration_id).run()
    return c.json({ machineId }, 201)
  })

  // ---- Heartbeat (signed by the machine key over the exact body) ----

  app.post('/v1/machines/:machineId/heartbeat', async (c) => {
    const machineId = c.req.param('machineId')
    const body = await c.req.text()
    const signature = c.req.header(MACHINE_HEARTBEAT_SIGNATURE_HEADER) ?? ''
    const machine = await db.prepare('SELECT public_key, account_id FROM machines WHERE machine_id = ?').bind(machineId).first<{ public_key: string; account_id: string }>()
    if (!machine) return c.json({ error: 'machine_not_registered' }, 404)
    if (!(await verifyEd25519(machine.public_key, machineHeartbeatMessage(machineId, await sha256Hex(body)), signature))) return c.json({ error: 'invalid_signature' }, 401)
    let json: unknown = null
    try {
      json = JSON.parse(body)
    } catch {}
    const parsed = machineHeartbeatRequestSchema.safeParse(json)
    if (!parsed.success) return c.json({ error: 'invalid_heartbeat' }, 400)
    const current = now()
    if (Math.abs(current - parsed.data.timestampMs) > CLOUD_SIGNATURE_MAX_SKEW_MS) return c.json({ error: 'stale_signature' }, 400)
    // A heartbeat without addresses means the machine has no direct listener (now): its old addresses are cleared. A
    // daemon from before multi-interface listening names the one interface beside its addresses.
    const addresses = (parsed.data.addresses ?? []).map((address) => (address.interface || !parsed.data.directInterface ? address : { ...address, interface: parsed.data.directInterface }))
    // A daemon that doesn't name its user keeps the one known.
    await db
      .prepare(
        'UPDATE machines SET last_seen_at_ms = ?, version = ?, platform = ?, os_user = COALESCE(?, os_user), name = CASE WHEN renamed = 1 THEN name ELSE COALESCE(?, name) END, updatable = ?, addresses_json = ?, direct_interface = ? WHERE machine_id = ?',
      )
      .bind(
        current,
        parsed.data.version,
        parsed.data.platform,
        parsed.data.user ?? null,
        parsed.data.name ?? null,
        parsed.data.updatable ? 1 : 0,
        addresses.length ? JSON.stringify(addresses) : null,
        parsed.data.addresses?.length ? (parsed.data.directInterface ?? null) : null,
        machineId,
      )
      .run()
    const trust = await machineTrust(machine.account_id)
    const removeListeners = await pendingListenerRemovals(machineId, addresses)
    const update = await pendingUpdate(machineId, parsed.data.version, current)
    return c.json({ ok: true, serverTimeMs: current, ...trust, ...(removeListeners.length ? { removeListeners } : {}), ...(update ? { update } : {}) })
  })

  // ---- Machine directory (the account's view; the cloud can remove a machine, never grant access to one) ----

  app.get('/v1/machines', requireAccount, async (c) => {
    const current = now()
    // The hint is best effort: GitHub unreachable leaves every machine without one.
    const latest = (await options.latestVersion?.().catch(() => null)) ?? null
    const { results } = await db
      .prepare(
        'SELECT machine_id, name, platform, os_user, public_key, version, registered_at_ms, last_seen_at_ms, addresses_json, direct_interface, updatable, update_version, update_requested_at_ms FROM machines WHERE account_id = ? ORDER BY registered_at_ms',
      )
      .bind(c.get('account').accountId)
      .all<{
        machine_id: string
        name: string
        platform: 'darwin' | 'linux'
        os_user: string | null
        public_key: string
        version: string | null
        registered_at_ms: number
        last_seen_at_ms: number | null
        addresses_json: string | null
        direct_interface: string | null
        updatable: number
        update_version: string | null
        update_requested_at_ms: number | null
      }>()
    const { results: removals } = await db
      .prepare('SELECT r.machine_id, r.interface, r.requested_at_ms FROM machine_listener_removals r JOIN machines m ON m.machine_id = r.machine_id WHERE m.account_id = ?')
      .bind(c.get('account').accountId)
      .all<{ machine_id: string; interface: string; requested_at_ms: number }>()
    const addressesOf = (row: { machine_id: string; addresses_json: string | null }) =>
      (row.addresses_json ? z.array(machineAddressSchema).catch([]).parse(JSON.parse(row.addresses_json)) : []).map((address) => ({
        ...address,
        removing: removals.some((removal) => removal.machine_id === row.machine_id && coveredBy(address, removal)),
      }))
    const machines: CloudMachine[] = await Promise.all(
      results.map(async (row) => ({
        machineId: row.machine_id,
        name: row.name,
        platform: row.platform,
        user: row.os_user,
        fingerprint: await keyFingerprint(row.public_key),
        version: row.version,
        registeredAtMs: row.registered_at_ms,
        lastSeenAtMs: row.last_seen_at_ms,
        online: row.last_seen_at_ms !== null && current - row.last_seen_at_ms < MACHINE_ONLINE_WINDOW_MS,
        addresses: addressesOf(row),
        directInterface: row.direct_interface,
        updateAvailable: Boolean(latest && row.version && compareVersions(row.version, latest) < 0),
        updatable: row.updatable === 1,
        update:
          row.update_version && row.update_requested_at_ms !== null && !(row.version && compareVersions(row.version, row.update_version) >= 0)
            ? {
                version: row.update_version,
                requestedAtMs: row.update_requested_at_ms,
                state: current - row.update_requested_at_ms < MACHINE_UPDATE_WINDOW_MS ? ('pending' as const) : ('stalled' as const),
              }
            : null,
      })),
    )
    return c.json({ machines, latestVersion: latest })
  })

  // The name the account shows (and Desktop, from the directory); the machine itself is not told. Once renamed, the
  // machine's host name no longer changes it.
  app.patch('/v1/machines/:machineId', requireAccount, async (c) => {
    const parsed = machineRenameRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_name' }, 400)
    const renamed = await db
      .prepare('UPDATE machines SET name = ?, renamed = 1 WHERE machine_id = ? AND account_id = ?')
      .bind(parsed.data.name, c.req.param('machineId'), c.get('account').accountId)
      .run()
    return renamed.meta.changes ? c.json({ ok: true, name: parsed.data.name }) : c.json({ error: 'machine_not_found' }, 404)
  })

  // Asks the machine to update to the newest release, at its next heartbeat. The cloud names only the version: the
  // machine installs it from the official GitHub releases itself, and only when it is newer than what it runs.
  app.post('/v1/machines/:machineId/update', requireAccount, async (c) => {
    const machineId = c.req.param('machineId') as string
    const machine = await db
      .prepare('SELECT version, last_seen_at_ms, updatable FROM machines WHERE machine_id = ? AND account_id = ?')
      .bind(machineId, c.get('account').accountId)
      .first<{ version: string | null; last_seen_at_ms: number | null; updatable: number }>()
    if (!machine) return c.json({ error: 'machine_not_found' }, 404)
    const current = now()
    if (machine.last_seen_at_ms === null || current - machine.last_seen_at_ms >= MACHINE_ONLINE_WINDOW_MS) return c.json({ error: 'machine_offline' }, 409)
    if (machine.updatable !== 1) return c.json({ error: 'not_updatable' }, 409)
    const latest = (await options.latestVersion?.().catch(() => null)) ?? null
    // Checked here too: a reply with a malformed update would fail the machine's whole reply, trust included.
    if (!latest || !RELEASE_VERSION_PATTERN.test(latest)) return c.json({ error: 'latest_version_unknown' }, 503)
    if (machine.version && compareVersions(machine.version, latest) >= 0) return c.json({ error: 'up_to_date' }, 409)
    await db.prepare('UPDATE machines SET update_version = ?, update_requested_at_ms = ? WHERE machine_id = ?').bind(latest, current, machineId).run()
    return c.json({ ok: true, version: latest })
  })

  // Has the machine stop listening on one interface for direct connections, at its next heartbeat. Only narrows: adding
  // an interface is done on the machine (`cotta connect --listen`).
  app.delete('/v1/machines/:machineId/listeners/:interface', requireAccount, async (c) => {
    const name = z.string().min(1).max(64).safeParse(c.req.param('interface'))
    if (!name.success) return c.json({ error: 'invalid_interface' }, 400)
    const machineId = c.req.param('machineId') as string
    const machine = await db.prepare('SELECT 1 AS found FROM machines WHERE machine_id = ? AND account_id = ?').bind(machineId, c.get('account').accountId).first()
    if (!machine) return c.json({ error: 'machine_not_found' }, 404)
    await db
      .prepare(
        `INSERT INTO machine_listener_removals (machine_id, interface, requested_at_ms) VALUES (?, ?, ?)
         ON CONFLICT (machine_id, interface) DO UPDATE SET requested_at_ms = excluded.requested_at_ms`,
      )
      .bind(machineId, name.data, now())
      .run()
    return c.json({ ok: true })
  })

  app.delete('/v1/machines/:machineId', requireAccount, async (c) => {
    const removed = await db.prepare('DELETE FROM machines WHERE machine_id = ? AND account_id = ?').bind(c.req.param('machineId'), c.get('account').accountId).run()
    return removed.meta.changes ? c.json({ ok: true }) : c.json({ error: 'machine_not_found' }, 404)
  })

  return app
}
