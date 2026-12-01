import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type Pty, TerminalRegistry } from './terminal-registry.js'
import { attachTerminalWebSocket, registerTerminalRoutes } from './terminal-websocket.js'

const servers: import('node:http').Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const APP = 'Bearer app-token'
const trustedClient = (authorization: string | undefined) => authorization === APP

function setup() {
  const written: string[] = []
  const resized: Array<[number, number]> = []
  let output: (data: string) => void = () => {}
  const pty: Pty = {
    pid: 1,
    write: (data) => written.push(data),
    resize: (cols, rows) => resized.push([cols, rows]),
    kill: () => {},
    onData: (listener) => {
      output = listener
      return { dispose() {} }
    },
    onExit: () => ({ dispose() {} }),
  }
  const registry = new TerminalRegistry(
    () => pty,
    tmpdir,
    () => {},
  )
  const app = new Hono()
  registerTerminalRoutes(app, { registry, trustedClient })
  return { registry, app, written, resized, output: (data: string) => output(data) }
}

async function listen(registry: TerminalRegistry) {
  const server = createServer()
  servers.push(server)
  attachTerminalWebSocket({ server, registry, trustedClient })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as import('node:net').AddressInfo).port
}

function connect(port: number, id: string, headers: Record<string, string>) {
  return new Promise<{ client: WebSocket } | { status: number }>((resolve) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${id}/socket`, { headers })
    client.once('open', () => resolve({ client }))
    client.once('unexpected-response', (_request, response) => resolve({ status: response.statusCode ?? 0 }))
    client.once('error', () => {})
  })
}

describe('terminal routes', () => {
  it('create, list and close terminals for a trusted client', async () => {
    const { app } = setup()
    const created = await app.request('/api/terminals', {
      method: 'POST',
      headers: { Authorization: APP, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: tmpdir(), cols: 100, rows: 30 }),
    })
    expect(created.status).toBe(201)
    const { terminal } = (await created.json()) as { terminal: { id: string; cwd: string } }
    expect(terminal.cwd).toBe(tmpdir())
    expect(((await (await app.request('/api/terminals', { headers: { Authorization: APP } })).json()) as { terminals: unknown[] }).terminals).toHaveLength(1)
    expect((await app.request(`/api/terminals/${terminal.id}`, { method: 'DELETE', headers: { Authorization: APP } })).status).toBe(200)
    expect((await app.request(`/api/terminals/${terminal.id}`, { method: 'DELETE', headers: { Authorization: APP } })).status).toBe(404)
  })

  it('refuse a browser, even a signed-in one, and a directory that is not there', async () => {
    const { app } = setup()
    expect((await app.request('/api/terminals', { method: 'POST', body: '{}' })).status).toBe(403)
    expect((await app.request('/api/terminals', { method: 'POST', headers: { Authorization: APP, Origin: 'https://example.com' }, body: '{}' })).status).toBe(403)
    const missing = await app.request('/api/terminals', { method: 'POST', headers: { Authorization: APP }, body: JSON.stringify({ cwd: '/no/such/dir' }) })
    expect(missing.status).toBe(400)
    expect(await missing.json()).toMatchObject({ error: 'invalid_cwd' })
  })
})

describe('terminal sockets', () => {
  it('carry input, resizes and output for a trusted client', async () => {
    const { registry, written, resized, output } = setup()
    const { id } = registry.create()
    const port = await listen(registry)
    const result = await connect(port, id, { Authorization: APP })
    if (!('client' in result)) throw new Error(`refused: ${result.status}`)
    const received = new Promise<string>((resolve) => result.client.once('message', (data) => resolve(String(data))))
    output('hello\n')
    expect(await received).toBe('hello\n')
    result.client.send(JSON.stringify({ type: 'input', data: 'pwd\r' }))
    result.client.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(written).toEqual(['pwd\r'])
    expect(resized).toEqual([[120, 40]])
    result.client.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(registry.get(id)?.attached).toBe(false)
  })

  it('refuse a page, a client without a session, and a terminal that ended', async () => {
    const { registry } = setup()
    const { id } = registry.create()
    const port = await listen(registry)
    expect(await connect(port, id, {})).toEqual({ status: 403 })
    expect(await connect(port, id, { Authorization: APP, Origin: `http://127.0.0.1:${port}` })).toEqual({ status: 403 })
    expect(await connect(port, '00000000-0000-0000-0000-000000000000', { Authorization: APP })).toEqual({ status: 404 })
  })
})
