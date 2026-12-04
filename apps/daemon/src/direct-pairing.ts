import { createHmac, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { DIRECT_PAIR_CODE_PATTERN, type DirectPairRequest, type DirectPairResponse, directPairProofText, directPairRequestSchema } from '@cotta/shared'
import { PairingError, type TrustedClientStore } from './trusted-clients.js'
import { v2Error } from './v2/api-error.js'

/** A code works for 30 minutes: long enough to download, install and approve the cloud registration first. */
export const DIRECT_PAIR_CODE_TTL_MS = 30 * 60 * 1000
const MAX_FAILURES_PER_MINUTE = 30

export class DirectPairError extends Error {
  constructor(readonly code: 'invalid_pair_code' | 'pairing_failed' | 'too_many_attempts' | 'client_revoked' | 'invalid_client') {
    super(code)
  }
}

function proof(code: string, text: string): Buffer {
  return createHmac('sha256', code).update(text, 'utf8').digest()
}

/**
 * Pairing for direct connections. `cotta connect --pair <code>` stores the code Desktop made; on first contact over the
 * direct listener the client proves it knows the code (bound to the certificate it sees), the daemon trusts its key and
 * proves the same back, so each side knows the other is the one the user connected by hand. A code is used once.
 */
export class DirectPairing {
  private failures: number[] = []

  constructor(
    private readonly db: DatabaseSync,
    private readonly clients: TrustedClientStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Stores a code from the command the user ran; the same code again keeps its first expiry. */
  addCode(code: string): { expiresAtMs: number } {
    if (!DIRECT_PAIR_CODE_PATTERN.test(code)) throw new DirectPairError('invalid_pair_code')
    const now = this.now()
    this.db.prepare('DELETE FROM direct_pair_codes WHERE expires_at_ms <= ? AND used_at_ms IS NULL').run(now)
    this.db.prepare('INSERT INTO direct_pair_codes (code, created_at_ms, expires_at_ms) VALUES (?, ?, ?) ON CONFLICT (code) DO NOTHING').run(code, now, now + DIRECT_PAIR_CODE_TTL_MS)
    const row = this.db.prepare('SELECT expires_at_ms FROM direct_pair_codes WHERE code = ?').get(code) as { expires_at_ms: number }
    return { expiresAtMs: row.expires_at_ms }
  }

  /** Codes still waiting for their client. */
  pendingCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM direct_pair_codes WHERE used_at_ms IS NULL AND expires_at_ms > ?').get(this.now()) as { count: number }).count
  }

  /**
   * Checks the client's proof against every live code, using the fingerprint of this daemon's own certificate: a client
   * that reached another certificate (a machine in the middle) cannot match. On a match the code is spent and the client
   * trusted; the response carries the daemon's proof.
   */
  pair(request: DirectPairRequest, context: { certificateFingerprint: string; machine: DirectPairResponse['machine'] }): DirectPairResponse {
    const now = this.now()
    this.failures = this.failures.filter((at) => at > now - 60_000)
    if (this.failures.length >= MAX_FAILURES_PER_MINUTE) throw new DirectPairError('too_many_attempts')
    const offered = Buffer.from(request.proof, 'base64url')
    const expected = directPairProofText('client', { certificateFingerprint: context.certificateFingerprint, clientPublicKey: request.publicKey, nonce: request.nonce })
    const codes = this.db.prepare('SELECT code FROM direct_pair_codes WHERE used_at_ms IS NULL AND expires_at_ms > ?').all(now) as Array<{ code: string }>
    const match = codes.find(({ code }) => {
      const candidate = proof(code, expected)
      return candidate.length === offered.length && timingSafeEqual(candidate, offered)
    })
    if (!match) {
      this.failures.push(now)
      throw new DirectPairError('pairing_failed')
    }
    // Trusting the key and spending the code are one change: never a trusted key whose code is still unspent, nor a
    // spent code with no client; only the first request to get here does either.
    let client: ReturnType<TrustedClientStore['approveKey']>
    this.db.exec('BEGIN IMMEDIATE')
    try {
      client = this.clients.approveKey({ publicKey: request.publicKey, name: request.name })
      const spent = this.db.prepare('UPDATE direct_pair_codes SET used_at_ms = ?, client_id = ? WHERE code = ? AND used_at_ms IS NULL').run(now, client.clientId, match.code)
      if (!spent.changes) throw new DirectPairError('pairing_failed')
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      if (error instanceof PairingError) throw new DirectPairError(error.code === 'client_revoked' ? 'client_revoked' : 'invalid_client')
      throw error
    }
    const daemonText = directPairProofText('daemon', {
      certificateFingerprint: context.certificateFingerprint,
      clientPublicKey: request.publicKey,
      nonce: request.nonce,
      machinePublicKey: context.machine.publicKey,
    })
    return { clientId: client.clientId, machine: context.machine, proof: proof(match.code, daemonText).toString('base64url') }
  }
}

/** What a client computes: its own proof, and the one it expects back (the daemon's), for the certificate it sees. */
export function directPairProofs(code: string, input: { certificateFingerprint: string; clientPublicKey: string; nonce: string; machinePublicKey: string }) {
  return {
    client: proof(code, directPairProofText('client', input)).toString('base64url'),
    daemon: proof(code, directPairProofText('daemon', input)).toString('base64url'),
  }
}

/** `POST /api/direct/pair`: only on the direct listener, where the certificate the client saw is this daemon's own. */
export function registerDirectPairRoute(
  app: import('hono').Hono,
  input: { pairing: DirectPairing; certificateFingerprint: () => string; machine: () => DirectPairResponse['machine']; isDirect: (c: import('hono').Context) => boolean },
): void {
  // Same exchange in both API versions; only the error shape differs.
  for (const [path, fail] of [
    ['/api/direct/pair', (c: import('hono').Context, status: 400 | 401 | 403 | 404 | 429, code: string) => c.json({ error: code }, status)],
    ['/api/v2/auth/direct/pair', (c: import('hono').Context, status: 400 | 401 | 403 | 404 | 429, code: string) => v2Error(c, status, code)],
  ] as const) {
    app.post(path, async (c) => {
      if (!input.isDirect(c)) return fail(c, 404, 'not_found')
      const parsed = directPairRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) return fail(c, 400, 'invalid_pair_request')
      try {
        return c.json(input.pairing.pair(parsed.data, { certificateFingerprint: input.certificateFingerprint(), machine: input.machine() }))
      } catch (error) {
        if (!(error instanceof DirectPairError)) throw error
        return fail(c, error.code === 'too_many_attempts' ? 429 : error.code === 'client_revoked' ? 403 : error.code === 'invalid_client' ? 400 : 401, error.code)
      }
    })
  }
}
