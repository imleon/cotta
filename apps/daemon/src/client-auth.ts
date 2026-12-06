import { randomBytes } from 'node:crypto'
import { clientAuthMessageText } from '@cotta/shared'
import { type AccessGrantPayload, accessGrantMessage, accessGrantPayloadSchema, CLOUD_SIGNATURE_MAX_SKEW_MS, splitAccessGrant } from '@cotta/shared/cloud-protocol'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { AccountTrust } from './cloud-registration.js'
import type { MachineIdentity } from './machine-identity.js'
import { keyId, verifyEd25519 } from './machine-identity.js'
import { v2Error } from './v2/api-error.js'

const CHALLENGE_TTL_MS = 60 * 1000
const MAX_OUTSTANDING_CHALLENGES = 1000

/** Domain-separated bytes a client signs to prove key possession to this specific machine. */
export function clientAuthMessage(machineFingerprint: string, clientId: string, nonce: string): Buffer {
  return Buffer.from(clientAuthMessageText(machineFingerprint, clientId, nonce), 'utf8')
}

const clientIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const challengeRequestSchema = z.strictObject({ clientId: clientIdSchema })
const sessionRequestSchema = z.strictObject({
  clientId: clientIdSchema,
  nonce: z.string().min(1).max(128),
  signature: z.string().min(1).max(256),
  /** The app's account access grant from the cloud (`POST /v1/auth/apps/grant`). */
  grant: z.string().min(1).max(4096),
})

/** Paths a client must reach before it holds a session token. */
export function isClientAuthPublicPath(path: string, method = 'POST'): boolean {
  // `GET /api/v2/auth/session` tells a client whether its token still works, so it needs one.
  return path === '/api/v2/auth/challenge' || (path === '/api/v2/auth/session' && method === 'POST')
}

/**
 * Why a request carries no working session (Machine API v2 error codes): `session_expired` — open a new one with the
 * grant; `access_revoked` — the app was revoked from the account, or the machine left it.
 */
export type AuthFailure = 'unauthorized' | 'session_expired' | 'access_revoked'

/** Why a grant opens no session (the error code of `POST /api/v2/auth/session`). */
export type GrantRefusal = 'machine_not_registered' | 'grant_invalid' | 'grant_expired' | 'grant_revoked' | 'wrong_account'

/** An open session: the app behind it and the grant it came with, re-checked against the account on every request. */
export type ClientSession = { clientId: string; accountId: string; grantIssuedAtMs: number; expiresAtMs: number }

/**
 * Checks an account access grant against this machine's account trust: signed by a current grant key, for this
 * machine's account, unexpired, and issued after any revocation of its app.
 */
export function verifyAccessGrant(grant: string, trust: AccountTrust | null, now: number): { payload: AccessGrantPayload } | { refusal: GrantRefusal } {
  if (!trust) return { refusal: 'machine_not_registered' }
  const parts = splitAccessGrant(grant)
  if (!parts) return { refusal: 'grant_invalid' }
  let payload: AccessGrantPayload
  try {
    payload = accessGrantPayloadSchema.parse(JSON.parse(Buffer.from(parts.encodedPayload, 'base64url').toString('utf8')))
  } catch {
    return { refusal: 'grant_invalid' }
  }
  const key = trust.grantKeys.find((candidate) => candidate.kid === payload.kid)
  if (!key || !verifyEd25519(key.publicKey, Buffer.from(accessGrantMessage(parts.encodedPayload), 'utf8'), Buffer.from(parts.signature, 'base64url'))) return { refusal: 'grant_invalid' }
  if (keyId(payload.clientPublicKey) !== payload.clientId) return { refusal: 'grant_invalid' }
  if (payload.accountId !== trust.accountId) return { refusal: 'wrong_account' }
  // A clock running ahead on the cloud is tolerated as heartbeats tolerate it; a grant from the future beyond that is not.
  if (payload.expiresAtMs <= now || payload.issuedAtMs > now + CLOUD_SIGNATURE_MAX_SKEW_MS) return { refusal: 'grant_expired' }
  if (revokedSince(trust, payload.clientId, payload.issuedAtMs)) return { refusal: 'grant_revoked' }
  return { payload }
}

/** Whether the account revoked this app at or after a grant was issued. */
function revokedSince(trust: AccountTrust, clientId: string, issuedAtMs: number): boolean {
  return trust.grantRevocations.some((revocation) => revocation.clientId === clientId && revocation.revokedAtMs >= issuedAtMs)
}

/**
 * Admits the apps of this machine's account. The app brings an account access grant signed by the cloud and signs a
 * nonce bound to this machine's fingerprint with the key the grant names, so a grant alone, intercepted, is useless. A
 * short-lived bearer token then carries the session; every request re-checks it against the account trust, so a
 * revocation or the machine leaving its account takes effect at once. Tokens live in memory and end with the daemon.
 */
export class ClientAuthenticator {
  private readonly challenges = new Map<string, { clientId: string; expiresAtMs: number }>()
  private readonly sessions = new Map<string, ClientSession>()

  constructor(
    private readonly trust: () => AccountTrust | null,
    private readonly machine: Pick<MachineIdentity, 'fingerprint' | 'publicKey'>,
    private readonly now: () => number = Date.now,
  ) {}

  private sweep(): void {
    const now = this.now()
    for (const [nonce, challenge] of this.challenges) if (challenge.expiresAtMs <= now) this.challenges.delete(nonce)
    for (const [token, session] of this.sessions) if (session.expiresAtMs <= now) this.sessions.delete(token)
  }

  /** A single-use nonce, or null when the machine admits no one (it is on no account) or too many are outstanding. */
  challenge(clientId: string): { nonce: string; expiresAtMs: number } | { refusal: 'machine_not_registered' | 'too_many_challenges' } {
    this.sweep()
    if (!this.trust()) return { refusal: 'machine_not_registered' }
    if (this.challenges.size >= MAX_OUTSTANDING_CHALLENGES) return { refusal: 'too_many_challenges' }
    const nonce = randomBytes(32).toString('base64url')
    const expiresAtMs = this.now() + CHALLENGE_TTL_MS
    this.challenges.set(nonce, { clientId, expiresAtMs })
    return { nonce, expiresAtMs }
  }

  /** Opens a session for a signed challenge and a grant. The nonce is consumed whether or not the rest holds. */
  openSession(input: z.infer<typeof sessionRequestSchema>): { token: string; expiresAtMs: number } | { refusal: GrantRefusal | 'client_authentication_failed' } {
    const challenge = this.challenges.get(input.nonce)
    this.challenges.delete(input.nonce)
    const now = this.now()
    if (!challenge || challenge.clientId !== input.clientId || challenge.expiresAtMs <= now) return { refusal: 'client_authentication_failed' }
    const verified = verifyAccessGrant(input.grant, this.trust(), now)
    if ('refusal' in verified) return verified
    if (verified.payload.clientId !== input.clientId) return { refusal: 'client_authentication_failed' }
    const signature = Buffer.from(input.signature, 'base64url')
    if (!verifyEd25519(verified.payload.clientPublicKey, clientAuthMessage(this.machine.fingerprint, input.clientId, input.nonce), signature)) return { refusal: 'client_authentication_failed' }
    const token = randomBytes(32).toString('base64url')
    const session: ClientSession = { clientId: input.clientId, accountId: verified.payload.accountId, grantIssuedAtMs: verified.payload.issuedAtMs, expiresAtMs: verified.payload.expiresAtMs }
    this.sessions.set(token, session)
    return { token, expiresAtMs: session.expiresAtMs }
  }

  /** Whether a session's app may still use this machine: same account, not revoked since its grant. Ignores its expiry. */
  stillAllowed(session: ClientSession): boolean {
    const trust = this.trust()
    return trust !== null && trust.accountId === session.accountId && !revokedSince(trust, session.clientId, session.grantIssuedAtMs)
  }

  /** The session behind a bearer token, or null when it is unknown, expired or no longer allowed. */
  authenticate(token: string): ClientSession | null {
    const result = this.check(token)
    return 'session' in result ? result.session : null
  }

  /**
   * The session behind a token, or why there is none. A token this daemon does not know (it expired with its grant, or
   * the daemon restarted) is `session_expired`: the client opens a new one. One whose app lost access is `access_revoked`.
   */
  check(token: string): { session: ClientSession } | { failure: Exclude<AuthFailure, 'unauthorized'> } {
    const session = this.sessions.get(token)
    if (!session) return { failure: 'session_expired' }
    if (session.expiresAtMs <= this.now()) {
      this.sessions.delete(token)
      return { failure: 'session_expired' }
    }
    if (!this.stillAllowed(session)) {
      this.sessions.delete(token)
      return { failure: 'access_revoked' }
    }
    return { session }
  }

  /** Machine API v2 auth routes (`/api/v2/auth/*`); errors are `{ error: { code, message } }`. */
  registerRoutes(app: Hono): void {
    const machine = { publicKey: this.machine.publicKey, fingerprint: this.machine.fingerprint }

    app.post('/api/v2/auth/challenge', async (c) => {
      const parsed = challengeRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return v2Error(c, 400, 'invalid_challenge_request')
      const challenge = this.challenge(parsed.data.clientId)
      if ('refusal' in challenge) return v2Error(c, challenge.refusal === 'too_many_challenges' ? 429 : 403, challenge.refusal)
      return c.json({ ...challenge, machine })
    })

    app.post('/api/v2/auth/session', async (c) => {
      const parsed = sessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return v2Error(c, 400, 'invalid_session_request')
      const session = this.openSession(parsed.data)
      if ('refusal' in session) return v2Error(c, session.refusal === 'machine_not_registered' ? 403 : 401, session.refusal)
      return c.json(session)
    })

    app.get('/api/v2/auth/session', (c) => {
      const session = this.authenticate(bearerToken(c.req.header('Authorization')) ?? '')
      return session ? c.json({ client: { clientId: session.clientId }, accountId: session.accountId, expiresAtMs: session.expiresAtMs, machine }) : v2Error(c, 401, 'session_expired')
    })
  }
}

/** Bearer token from an `Authorization: Bearer …` header, if present. */
export function bearerToken(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/)
  return match?.[1] ?? null
}
