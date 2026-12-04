import { createServer } from 'node:http'
import { connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { TerminalRegistry } from './terminal-registry.js'
import type { TerminalBackend, TerminalConnection } from './terminal-shim.js'
import { attachTerminalWebSocket, CLOSE_CLIENT_REVOKED, registerTerminalRoutes } from './terminal-websocket.js'

const servers: import('node:http').Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

const APP = 'Bearer app-token'
const trustedClient = (authorization: string | undefined) => authorization === APP

function setup() {
  const written: string[] = []
  const resized: Array<[number, number]> = []
  // As cotta-shim does for the registry: only the newest connection hears the shell.
  const connections: Array<{ output: Array<(data: Buffer) => void> }> = []
  let count = 0
  const connect = (): TerminalConnection => {
    const connection = { output: [] as Array<(data: Buffer) => void> }
    connections.push(connection)
    return {
      onOutput: (listener) => connection.output.push(listener),
      onExit: () => {},
      onLost: () => {},
      write: (data) => written.push(data),
      resize: (cols, rows) => resized.push([cols, rows]),
      hangUp: () => {},
      disconnect: () => {},
    }
  }
  const backend: TerminalBackend = { start: () => ({ socketPath: `/fake/t-${count++}.sock`, connection: connect() }), connect }
  const registry = new TerminalRegistry({ backend, homeDirectory: tmpdir, shimExecutable: () => '/bin/cotta-shim' })
  const app = new Hono()
  registerTerminalRoutes(app, { registry, trustedClient })
  const output = (data: string) => {
    for (const listener of connections.at(-1)?.output ?? []) listener(Buffer.from(data))
  }
  return { registry, app, written, resized, output }
}

async function listen(registry: TerminalRegistry, options: { watchClient?: () => () => boolean; recheckMs?: number } = {}) {
  const server = createServer()
  servers.push(server)
  attachTerminalWebSocket({ server, registry, trustedClient, ...options })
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

  it('answer a malformed target with 400 instead of taking the daemon down', async () => {
    const { registry } = setup()
    const port = await listen(registry)
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connectTcp(port, '127.0.0.1', () =>
        socket.write('GET //:80/ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'),
      )
      let text = ''
      socket.on('data', (chunk) => (text += chunk))
      socket.on('close', () => resolve(text))
      socket.on('error', reject)
    })
    expect(response).toMatch(/^HTTP\/1.1 400/)
    // Still serving.
    const { id } = registry.create()
    const after = await connect(port, id, { Authorization: APP })
    expect('client' in after).toBe(true)
    if ('client' in after) after.client.close()
  })

  it('end once their client is revoked: on its next message, or at the next check', async () => {
    const { registry, written } = setup()
    let trusted = true
    const port = await listen(registry, { watchClient: () => () => trusted, recheckMs: 50 })

    const first = registry.create()
    const onMessage = await connect(port, first.id, { Authorization: APP })
    if (!('client' in onMessage)) throw new Error('refused')
    const closedOnMessage = new Promise<number>((resolve) => onMessage.client.once('close', (code) => resolve(code)))
    trusted = false
    onMessage.client.send(JSON.stringify({ type: 'input', data: 'rm -rf ~\r' }))
    expect(await closedOnMessage).toBe(CLOSE_CLIENT_REVOKED)
    expect(written).toEqual([])

    trusted = true
    const second = registry.create()
    const idle = await connect(port, second.id, { Authorization: APP })
    if (!('client' in idle)) throw new Error('refused')
    const closedIdle = new Promise<number>((resolve) => idle.client.once('close', (code) => resolve(code)))
    trusted = false
    expect(await closedIdle).toBe(CLOSE_CLIENT_REVOKED)
  })
})
