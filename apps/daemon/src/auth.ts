import type { Context, Hono, Next } from 'hono'
import { type AuthFailure, bearerToken, type ClientAuthenticator, isClientAuthPublicPath } from './client-auth.js'
import { v2Error } from './v2/api-error.js'

/** Paths of either API version that answer without a session. */
export function isPublicPath(path: string): boolean {
  return path === '/api/health' || path === '/api/v2/machine/health' || path === '/api/direct/pair' || path === '/api/v2/auth/direct/pair' || path === '/api/auth/session'
}

/** The 401 for a request without a working session: v2 says why (see AuthFailure), v1 only `unauthorized`. */
export function unauthorized(c: Context, failure: AuthFailure): Response {
  return c.req.path.startsWith('/api/v2/') ? v2Error(c, 401, failure) : c.json({ error: 'unauthorized' }, 401)
}

/** Whether a request's `Authorization` header carries a working session, and why not. */
export function checkAuthorization(authenticator: Pick<ClientAuthenticator, 'check'> | undefined, authorization: string | undefined): { ok: true } | { ok: false; failure: AuthFailure } {
  const token = bearerToken(authorization)
  if (!token || !authenticator) return { ok: false, failure: 'unauthorized' }
  const result = authenticator.check(token)
  return 'client' in result ? { ok: true } : { ok: false, failure: result.failure }
}

export type CottaAuth = ReturnType<typeof createAuth>

/** Pass-through auth for tests whose subject is not access control. */
export function noopAuth(): CottaAuth {
  return {
    middleware: async (_c: Context, next: Next) => {
      await next()
      return undefined
    },
    registerRoutes: () => {},
    trustedClient: () => true,
    watchClient: () => () => true,
  }
}

/**
 * Access for trusted clients only (Desktop and other apps that hold a key this machine approved): each request carries
 * a bearer token from the client's signed challenge. Health, direct pairing and the challenge itself answer without one.
 */
export function createAuth(input: { clientAuthenticator?: Pick<ClientAuthenticator, 'authenticate' | 'check' | 'stillTrusted'> } = {}) {
  const authenticate = (authorization: string | undefined) => {
    const token = bearerToken(authorization)
    return token ? (input.clientAuthenticator?.authenticate(token) ?? null) : null
  }

  const middleware = async (c: Context, next: Next) => {
    // `/api/direct/pair` answers only on the direct listener, where its code is the credential (see direct-pairing).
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

  function registerRoutes(app: Hono): void {
    app.get('/api/auth/session', (c) => {
      const client = authenticate(c.req.header('Authorization'))
      return c.json(client ? { authenticated: true, client: { clientId: client.clientId, name: client.name } } : { authenticated: false })
    })
  }

  return {
    middleware,
    registerRoutes,
    /** Whether an `Authorization` header carries a trusted client's session. */
    trustedClient: (authorization: string | undefined) => Boolean(authenticate(authorization)),
    /**
     * For a connection that outlives its request (a terminal): the client behind `authorization`, as a check that stays
     * true until that client is revoked. Its token expiring does not end the connection. Null when not trusted now.
     */
    watchClient: (authorization: string | undefined): (() => boolean) | null => {
      const client = authenticate(authorization)
      if (!client) return null
      return () => input.clientAuthenticator?.stillTrusted(client.clientId) ?? true
    },
  }
}
