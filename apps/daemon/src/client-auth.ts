import { randomBytes } from 'node:crypto'
import { type AuthClient, clientAuthMessageText } from '@cotta/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import type { MachineIdentity } from './machine-identity.js'
import { verifyEd25519 } from './machine-identity.js'
import { formatPairingCode, PairingError, type TrustedClient, type TrustedClientStore } from './trusted-clients.js'
import { v2Error } from './v2/api-error.js'

const CHALLENGE_TTL_MS = 60 * 1000
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const MAX_OUTSTANDING_CHALLENGES = 1000

/** Domain-separated bytes a client signs to prove key possession to this specific machine. */
export function clientAuthMessage(machineFingerprint: string, clientId: string, nonce: string): Buffer {
  return Buffer.from(clientAuthMessageText(machineFingerprint, clientId, nonce), 'utf8')
}

const pairingRequestSchema = z.strictObject({ publicKey: z.string(), name: z.string() })
const challengeRequestSchema = z.strictObject({ clientId: z.string().min(1).max(64) })
const sessionRequestSchema = z.strictObject({ clientId: z.string().min(1).max(64), nonce: z.string().min(1).max(128), signature: z.string().min(1).max(256) })

/** Paths a client must reach before it holds a session token. */
export function isClientAuthPublicPath(path: string, method = 'POST'): boolean {
  if (path === '/api/clients/pairings' || path.startsWith('/api/clients/pairings/') || path === '/api/clients/challenge' || path === '/api/clients/session') return true
  // v2: `GET /api/v2/auth/session` tells a client whether its token still works, so it needs one.
  return path === '/api/v2/auth/pairings' || path.startsWith('/api/v2/auth/pairings/') || path === '/api/v2/auth/challenge' || (path === '/api/v2/auth/session' && method === 'POST')
}

/** Why a request carries no working session (Machine API v2 error codes): sign the challenge again, or pair again. */
export type AuthFailure = 'unauthorized' | 'session_expired' | 'client_not_trusted'

/**
 * Challenge-response authentication of trusted clients, the way SSH authenticates a user key: the daemon issues a nonce,
 * the client signs it (bound to this machine's fingerprint) with its private key, and the daemon verifies against the
 * key it approved. A short-lived bearer token then carries the authenticated client; the client's trust is re-checked
 * on every request, so a revoke takes effect immediately. Tokens live in memory and do not survive a daemon restart.
 */
export class ClientAuthenticator {
  private readonly challenges = new Map<string, { clientId: string; expiresAtMs: number }>()
  private readonly sessions = new Map<string, { clientId: string; expiresAtMs: number }>()
  /** Called after a client is revoked here, so the cloud hears of it without waiting for the next heartbeat. */
  clientsChanged: () => void = () => {}

  constructor(
    private readonly store: TrustedClientStore,
    private readonly machine: Pick<MachineIdentity, 'fingerprint' | 'publicKey'>,
    private readonly now: () => number = Date.now,
  ) {}

  private sweep(): void {
    const now = this.now()
    for (const [nonce, challenge] of this.challenges) if (challenge.expiresAtMs <= now) this.challenges.delete(nonce)
    for (const [token, session] of this.sessions) if (session.expiresAtMs <= now) this.sessions.delete(token)
  }

  /** A single-use nonce. Issued only for a trusted client, so unknown keys learn nothing beyond "not trusted". */
  challenge(clientId: string): { nonce: string; expiresAtMs: number } | null {
    this.sweep()
    if (!this.store.activeClient(clientId) || this.challenges.size >= MAX_OUTSTANDING_CHALLENGES) return null
    const nonce = randomBytes(32).toString('base64url')
    const expiresAtMs = this.now() + CHALLENGE_TTL_MS
    this.challenges.set(nonce, { clientId, expiresAtMs })
    return { nonce, expiresAtMs }
  }

  /** Verifies a signed challenge and opens a session. The nonce is consumed whether or not the signature is valid. */
  openSession(input: { clientId: string; nonce: string; signature: string }): { token: string; expiresAtMs: number } | null {
    const challenge = this.challenges.get(input.nonce)
    this.challenges.delete(input.nonce)
    if (!challenge || challenge.clientId !== input.clientId || challenge.expiresAtMs <= this.now()) return null
    const client = this.store.activeClient(input.clientId)
    if (!client) return null
    const signature = Buffer.from(input.signature, 'base64url')
    if (!verifyEd25519(client.publicKey, clientAuthMessage(this.machine.fingerprint, client.clientId, input.nonce), signature)) return null
    const token = randomBytes(32).toString('base64url')
    const expiresAtMs = this.now() + SESSION_TTL_MS
    this.sessions.set(token, { clientId: client.clientId, expiresAtMs })
    return { token, expiresAtMs }
  }

  /** Whether a client is still trusted (not revoked), whatever became of its tokens. */
  stillTrusted(clientId: string): boolean {
    return this.store.activeClient(clientId) !== null
  }

  /** The trusted client behind a bearer token, or null when the token is unknown, expired or its client was revoked. */
  authenticate(token: string): TrustedClient | null {
    const result = this.check(token)
    return 'client' in result ? result.client : null
  }

  /**
   * The client behind a token, or why there is none. A token this daemon does not know (it expired, or the daemon
   * restarted) is `session_expired`: the client signs a new challenge. A revoked client's token is `client_not_trusted`.
   */
  check(token: string): { client: TrustedClient } | { failure: Exclude<AuthFailure, 'unauthorized'> } {
    const session = this.sessions.get(token)
    if (!session) return { failure: 'session_expired' }
    if (session.expiresAtMs <= this.now()) {
      this.sessions.delete(token)
      return { failure: 'session_expired' }
    }
    const client = this.store.activeClient(session.clientId)
    if (!client) {
      this.sessions.delete(token)
      return { failure: 'client_not_trusted' }
    }
    return { client }
  }

  private authClients(currentToken: string | null): AuthClient[] {
    const current = currentToken ? this.authenticate(currentToken)?.clientId : undefined
    return this.store.list({ includeRevoked: true }).map((client) => ({
      clientId: client.clientId,
      name: client.name,
      fingerprint: client.fingerprint,
      approvalMethod: client.approvalMethod,
      approvedAtMs: client.approvedAtMs,
      revokedAtMs: client.revokedAtMs,
      current: client.clientId === current,
    }))
  }

  /** Revokes a client for good; false when this machine never knew it. */
  private revokeClient(clientId: string): boolean {
    if (!this.store.client(clientId)) return false
    const [revoked] = this.store.revokeIds([clientId])
    if (revoked) {
      console.log(`Client revoked: ${revoked.name} (${revoked.clientId.slice(0, 12)})`)
      this.clientsChanged()
    }
    return true
  }

  private pairingStatus(code: string) {
    const request = this.store.pairing(code)
    if (!request) return null
    const status = request.approvedAtMs !== null ? (this.store.activeClient(request.clientId) ? 'approved' : 'revoked') : request.expiresAtMs <= this.now() ? 'expired' : 'pending'
    return { status, clientId: request.clientId }
  }

  /** Machine API v2 auth routes (`/api/v2/auth/*`); errors are `{ error: { code, message } }`. */
  registerV2Routes(app: Hono): void {
    const machine = { publicKey: this.machine.publicKey, fingerprint: this.machine.fingerprint }

    app.post('/api/v2/auth/pairings', async (c) => {
      const parsed = pairingRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return v2Error(c, 400, 'invalid_pairing_request')
      try {
        const request = this.store.requestPairing(parsed.data)
        return c.json({ code: formatPairingCode(request.code), clientId: request.clientId, fingerprint: request.fingerprint, expiresAtMs: request.expiresAtMs, machine }, 201)
      } catch (error) {
        if (error instanceof PairingError) return v2Error(c, error.code === 'too_many_pending_pairings' ? 429 : error.code === 'client_revoked' ? 403 : 400, error.code)
        throw error
      }
    })

    app.get('/api/v2/auth/pairings/:code', (c) => {
      const pairing = this.pairingStatus(c.req.param('code'))
      return pairing ? c.json({ ...pairing, machine }) : v2Error(c, 404, 'pairing_not_found')
    })

    app.post('/api/v2/auth/challenge', async (c) => {
      const parsed = challengeRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return v2Error(c, 400, 'invalid_challenge_request')
      const challenge = this.challenge(parsed.data.clientId)
      return challenge ? c.json({ ...challenge, machine }) : v2Error(c, 403, 'client_not_trusted')
    })

    app.post('/api/v2/auth/session', async (c) => {
      const parsed = sessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return v2Error(c, 400, 'invalid_session_request')
      const session = this.openSession(parsed.data)
      return session ? c.json(session) : v2Error(c, 401, 'client_authentication_failed')
    })

    app.get('/api/v2/auth/session', (c) => {
      const client = this.authenticate(bearerToken(c.req.header('Authorization')) ?? '')
      return client ? c.json({ client: { clientId: client.clientId, name: client.name }, machine }) : v2Error(c, 401, 'session_expired')
    })

    app.get('/api/v2/auth/clients', (c) => c.json({ items: this.authClients(bearerToken(c.req.header('Authorization'))) }))

    // Permanent: the same key can never be trusted again (pairing refuses it); a new key must pair.
    app.delete('/api/v2/auth/clients/:clientId', (c) => (this.revokeClient(c.req.param('clientId')) ? c.json({ ok: true }) : v2Error(c, 404, 'client_not_found')))
  }

  registerRoutes(app: Hono): void {
    const machine = { publicKey: this.machine.publicKey, fingerprint: this.machine.fingerprint }

    app.post('/api/clients/pairings', async (c) => {
      const parsed = pairingRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return c.json({ error: 'invalid_pairing_request' }, 400)
      try {
        const request = this.store.requestPairing(parsed.data)
        return c.json({ code: formatPairingCode(request.code), clientId: request.clientId, fingerprint: request.fingerprint, expiresAtMs: request.expiresAtMs, machine }, 201)
      } catch (error) {
        if (error instanceof PairingError) return c.json({ error: error.code }, error.code === 'too_many_pending_pairings' ? 429 : error.code === 'client_revoked' ? 403 : 400)
        throw error
      }
    })

    app.get('/api/clients/pairings/:code', (c) => {
      const pairing = this.pairingStatus(c.req.param('code'))
      return pairing ? c.json({ ...pairing, machine }) : c.json({ error: 'pairing_not_found' }, 404)
    })

    app.post('/api/clients/challenge', async (c) => {
      const parsed = challengeRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return c.json({ error: 'invalid_challenge_request' }, 400)
      const challenge = this.challenge(parsed.data.clientId)
      if (!challenge) return c.json({ error: 'client_not_trusted' }, 403)
      return c.json({ ...challenge, machine })
    })

    app.post('/api/clients/session', async (c) => {
      const parsed = sessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return c.json({ error: 'invalid_session_request' }, 400)
      const session = this.openSession(parsed.data)
      if (!session) return c.json({ error: 'client_authentication_failed' }, 401)
      return c.json(session)
    })
  }
}

/** Bearer token from an `Authorization: Bearer …` header, if present. */
export function bearerToken(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})$/)
  return match?.[1] ?? null
}
