import type { Context, Next } from 'hono'
import { type AuthFailure, bearerToken, type ClientAuthenticator, isClientAuthPublicPath } from './client-auth.js'
import { v2Error } from './v2/api-error.js'

/** Paths that answer without a session. */
export function isPublicPath(path: string): boolean {
  return path === '/api/v2/machine/health'
}

/** The 401 for a request without a working session: v2 says why (see AuthFailure); the terminal routes only `unauthorized`. */
export function unauthorized(c: Context, failure: AuthFailure): Response {
  return c.req.path.startsWith('/api/v2/') ? v2Error(c, 401, failure) : c.json({ error: 'unauthorized' }, 401)
}

/** Whether a request's `Authorization` header carries a working session, and why not. */
export function checkAuthorization(authenticator: Pick<ClientAuthenticator, 'check'> | undefined, authorization: string | undefined): { ok: true } | { ok: false; failure: AuthFailure } {
  const token = bearerToken(authorization)
  if (!token || !authenticator) return { ok: false, failure: 'unauthorized' }
  const result = authenticator.check(token)
  return 'session' in result ? { ok: true } : { ok: false, failure: result.failure }
}

export type CottaAuth = ReturnType<typeof createAuth>

/** Pass-through auth for tests whose subject is not access control. */
export function noopAuth(): CottaAuth {
  return {
    middleware: async (_c: Context, next: Next) => {
      await next()
      return undefined
    },
    trustedClient: () => true,
    watchClient: () => () => true,
  }
}

/**
 * Access for the apps of this machine's account only: each request carries a bearer token from a session the app opened
 * with its account access grant and a signed challenge. Health and the challenge itself answer without one.
 */
export function createAuth(input: { clientAuthenticator?: Pick<ClientAuthenticator, 'authenticate' | 'check' | 'stillAllowed'> } = {}) {
  const authenticate = (authorization: string | undefined) => {
    const token = bearerToken(authorization)
    return token ? (input.clientAuthenticator?.authenticate(token) ?? null) : null
  }

  const middleware = async (c: Context, next: Next) => {
    if (isPublicPath(c.req.path) || (input.clientAuthenticator && isClientAuthPublicPath(c.req.path, c.req.method))) {
      await next()
      return
    }
    const result = checkAuthorization(input.clientAuthenticator, c.req.header('Authorization'))
    if (result.ok) {
      await next()
      return
    }
    return unauthorized(c, result.failure)
  }

  return {
    middleware,
    /** Whether an `Authorization` header carries a working session of an app of the account. */
    trustedClient: (authorization: string | undefined) => Boolean(authenticate(authorization)),
    /**
     * For a connection that outlives its request (a terminal): the app behind `authorization`, as a check that stays
     * true until it loses access (revoked, or the machine left the account). Its token expiring does not end the
     * connection. Null when it has no working session now.
     */
    watchClient: (authorization: string | undefined): (() => boolean) | null => {
      const session = authenticate(authorization)
      if (!session) return null
      return () => input.clientAuthenticator?.stillAllowed(session) ?? true
    },
  }
}
