import type { Context, Hono, Next } from 'hono'
import { bearerToken, type ClientAuthenticator, isClientAuthPublicPath } from './client-auth.js'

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
  }
}

/**
 * Access for trusted clients only (Desktop and other apps that hold a key this machine approved): each request carries
 * a bearer token from the client's signed challenge. Health, direct pairing and the challenge itself answer without one.
 */
export function createAuth(input: { clientAuthenticator?: Pick<ClientAuthenticator, 'authenticate'> } = {}) {
  const authenticate = (authorization: string | undefined) => {
    const token = bearerToken(authorization)
    return token ? (input.clientAuthenticator?.authenticate(token) ?? null) : null
  }

  const middleware = async (c: Context, next: Next) => {
    // `/api/direct/pair` answers only on the direct listener, where its code is the credential (see direct-pairing).
    if (c.req.path === '/api/health' || c.req.path === '/api/direct/pair' || c.req.path === '/api/auth/session' || (input.clientAuthenticator && isClientAuthPublicPath(c.req.path))) {
      await next()
      return
    }
    if (authenticate(c.req.header('Authorization'))) {
      await next()
      return
    }
    return c.json({ error: 'unauthorized' }, 401)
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
  }
}
