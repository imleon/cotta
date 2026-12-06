import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Hono } from 'hono'
import { WebSocketServer } from 'ws'
import { z } from 'zod'
import { TerminalError, type TerminalRegistry } from './terminal-registry.js'

const MAX_INPUT_BYTES = 64 * 1024
const MAX_COLS = 1000
const MAX_ROWS = 1000
const SOCKET_PATH = /^\/api\/terminals\/([0-9a-f-]{36})\/socket$/

/** Whether an `Authorization` header carries a session of an app of the account (Desktop, never a browser). */
export type TrustedClientCheck = (authorization: string | undefined) => boolean

const dimensionsSchema = z.object({ cols: z.number().int().min(1).max(MAX_COLS), rows: z.number().int().min(1).max(MAX_ROWS) })
const createSchema = z.strictObject({ cwd: z.string().min(1).nullable().optional(), cols: dimensionsSchema.shape.cols.optional(), rows: dimensionsSchema.shape.rows.optional() })
const messageSchema = z.discriminatedUnion('type', [z.object({ type: z.literal('resize') }).extend(dimensionsSchema.shape), z.object({ type: z.literal('input'), data: z.string() })])

/**
 * Terminals are for the account's apps only (stage 4: the Web offers no terminal). A browser cannot set `Authorization`
 * on a WebSocket, and a request from a page carries `Origin`; both are refused, so a page can never reach a shell.
 */
function trusted(check: TrustedClientCheck, headers: { authorization?: string; origin?: string }): boolean {
  return !headers.origin && check(headers.authorization)
}

/**
 * `GET /api/terminals` lists this machine's terminals, `POST /api/terminals { cwd?, cols?, rows? }` starts one in a
 * directory (home when absent), `DELETE /api/terminals/:id` closes one. Its input and output go over the WebSocket.
 */
export function registerTerminalRoutes(app: Hono, input: { registry: TerminalRegistry; trustedClient: TrustedClientCheck }): void {
  const allowed = (c: { req: { header(name: string): string | undefined } }) => trusted(input.trustedClient, { authorization: c.req.header('Authorization'), origin: c.req.header('Origin') })
  app.get('/api/terminals', (c) => (allowed(c) ? c.json({ terminals: input.registry.list() }) : c.json({ error: 'terminal_requires_app' }, 403)))
  app.post('/api/terminals', async (c) => {
    if (!allowed(c)) return c.json({ error: 'terminal_requires_app' }, 403)
    const parsed = createSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
    try {
      return c.json({ terminal: input.registry.create(parsed.data) }, 201)
    } catch (error) {
      if (error instanceof TerminalError) return c.json({ error: error.code, message: error.message }, error.code === 'too_many_terminals' ? 409 : error.code === 'terminal_unavailable' ? 503 : 400)
      throw error
    }
  })
  app.delete('/api/terminals/:id', (c) => {
    if (!allowed(c)) return c.json({ error: 'terminal_requires_app' }, 403)
    return input.registry.close(c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'terminal_not_found' }, 404)
  })
}

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

/** Serves terminal WebSockets on `server` (the loopback server and the direct listener both). */
/** How often an open terminal checks that its client has not been revoked, besides on every message. */
const TRUST_RECHECK_MS = 60_000
/** Close code for a terminal whose client was revoked. */
export const CLOSE_CLIENT_REVOKED = 4401

export function attachTerminalWebSocket(input: {
  server: Pick<Server, 'on'>
  registry: TerminalRegistry
  trustedClient: TrustedClientCheck
  /** The client behind a connection, as a check that holds until it is revoked (auth.watchClient). */
  watchClient?: (authorization: string | undefined) => (() => boolean) | null
  recheckMs?: number
}): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES })
  input.server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (request.method !== 'GET') return reject(socket, 405, 'Method Not Allowed')
    // Before authentication: a target Node's parser accepts but URL rejects (`//:80/`) must not throw out of this
    // listener, which would take the daemon down.
    let pathname: string
    try {
      pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    } catch {
      return reject(socket, 400, 'Bad Request')
    }
    const id = pathname.match(SOCKET_PATH)?.[1]
    if (!id) return reject(socket, 404, 'Not Found')
    if (!trusted(input.trustedClient, { authorization: request.headers.authorization, origin: request.headers.origin })) return reject(socket, 403, 'Forbidden')
    if (!input.registry.get(id)) return reject(socket, 404, 'Not Found')
    const stillTrusted = input.watchClient?.(request.headers.authorization) ?? (() => true)
    wss.handleUpgrade(request, socket, head, (websocket) => {
      // Checked at the handshake only, a revoked client would keep its shell: check again on every message and now
      // and then, and end the connection once the client is revoked.
      const revoked = () => {
        if (stillTrusted()) return false
        websocket.close(CLOSE_CLIENT_REVOKED, 'client revoked')
        return true
      }
      const recheck = setInterval(revoked, input.recheckMs ?? TRUST_RECHECK_MS)
      recheck.unref()
      websocket.once('close', () => clearInterval(recheck))
      // ws emits 'error' (e.g. RangeError on a frame exceeding maxPayload); an unhandled 'error' event crashes the process.
      websocket.on('error', () => websocket.close(1011, 'terminal error'))
      let terminal: ReturnType<TerminalRegistry['attach']>
      try {
        terminal = input.registry.attach(id, websocket)
      } catch {
        return websocket.close(4404, 'terminal ended')
      }
      websocket.once('close', () => terminal.detach())
      websocket.on('message', (data, isBinary) => {
        if (revoked()) return
        if (isBinary) return websocket.close(1003, 'invalid terminal message')
        let message: z.infer<typeof messageSchema>
        try {
          message = messageSchema.parse(JSON.parse(data.toString()))
        } catch {
          return websocket.close(1003, 'invalid terminal message')
        }
        if (message.type === 'resize') terminal.resize(message.cols, message.rows)
        else terminal.write(message.data)
      })
    })
  })
}
