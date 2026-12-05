import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createAuth } from './auth.js'

/** An authenticator that knows exactly one token. */
const client = { clientId: 'c1', name: 'Test Mac' }
const authenticator = {
  authenticate: (token: string) => (token === 'a'.repeat(32) ? client : null),
  check: (token: string) => (token === 'a'.repeat(32) ? { client } : { failure: 'session_expired' }),
} as never

function app() {
  const auth = createAuth({ clientAuthenticator: authenticator })
  const hono = new Hono()
  hono.use('*', auth.middleware)
  hono.get('/api/v2/projects', (c) => c.json({ ok: true }))
  hono.get('/api/v2/machine/health', (c) => c.json({ ok: true }))
  return { hono, auth }
}

describe('trusted-client auth', () => {
  it('lets a trusted client through and refuses everything else', async () => {
    const { hono } = app()
    expect((await hono.request('/api/v2/projects')).status).toBe(401)
    expect((await hono.request('/api/v2/projects', { headers: { Authorization: `Bearer ${'b'.repeat(32)}` } })).status).toBe(401)
    expect((await hono.request('/api/v2/projects', { headers: { Authorization: `Bearer ${'a'.repeat(32)}` } })).status).toBe(200)
  })

  it('keeps health public', async () => {
    const { hono } = app()
    expect((await hono.request('/api/v2/machine/health')).status).toBe(200)
  })

  it('answers whether a header carries a trusted client', () => {
    const { auth } = app()
    expect(auth.trustedClient(`Bearer ${'a'.repeat(32)}`)).toBe(true)
    expect(auth.trustedClient(undefined)).toBe(false)
  })
})
