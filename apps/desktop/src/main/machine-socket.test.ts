import { createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { pinnedFetch } from './direct-connection.js'
import { type PagePort, relayMachineSocket, type SocketToPage } from './machine-socket.js'
import { CERT_A, CERT_B } from './test-certificates.js'

const PATH = '/api/terminals/0b8a5f3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b/socket'
const servers: Server[] = []
const sockets = new Set<import('node:stream').Duplex>()

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

/** A daemon's terminal socket: accepts the token it is given, echoes text back as bytes. */
async function daemon(options: { tls?: typeof CERT_A; token?: () => string } = {}) {
  const server = options.tls ? createHttpsServer({ key: options.tls.keyPem, cert: options.tls.certificatePem }) : createHttpServer()
  servers.push(server)
  const seen: Array<string | undefined> = []
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    sockets.add(socket)
    seen.push(request.headers.authorization)
    if (request.url !== PATH || request.headers.authorization !== `Bearer ${options.token?.() ?? 'good'}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return socket.destroy()
    }
    wss.handleUpgrade(request, socket, head, (ws) => ws.on('message', (data) => ws.send(Buffer.from(`echo:${data}`))))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}`, seen }
}

/** The page's end: what it receives, and a way to send. */
function page() {
  const received: SocketToPage[] = []
  const listeners: Record<string, Array<(event: { data: unknown }) => void>> = { message: [], close: [] }
  let notify: () => void = () => {}
  const port: PagePort = {
    postMessage: (message) => {
      received.push(message)
      notify()
    },
    on: (event: 'message' | 'close', listener: (event: { data: unknown }) => void) => listeners[event]?.push(listener),
    start() {},
    close() {},
  } as PagePort
  const until = (predicate: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; received ${JSON.stringify(received)}`)), 3000)
      notify = () => {
        if (predicate()) {
          clearTimeout(timer)
          resolve()
        }
      }
      notify()
    })
  const send = (data: string) => {
    for (const listener of listeners.message ?? []) listener({ data: { type: 'send', data } })
  }
  return { port, received, until, send }
}

const text = (message: SocketToPage | undefined) => (message?.type === 'message' && typeof message.data !== 'string' ? Buffer.from(message.data).toString() : null)

describe('relaying a machine socket for the page', () => {
  it('opens it with the session the main process holds and carries text both ways', async () => {
    const { url, seen } = await daemon()
    const { port, received, until, send } = page()
    await relayMachineSocket({ sessionFor: async () => ({ token: 'good', daemonUrl: url }) }, PATH, port)
    await until(() => received.some((message) => message.type === 'open'))
    send('ls')
    await until(() => received.some((message) => text(message) === 'echo:ls'))
    expect(seen).toEqual(['Bearer good'])
  })

  it('tries once more with a new session when the first is refused', async () => {
    let current = 'new'
    const { url, seen } = await daemon({ token: () => current })
    const { port, received, until } = page()
    const stale: Array<string | undefined> = []
    await relayMachineSocket(
      {
        sessionFor: async (old) => {
          stale.push(old)
          return { token: old ? current : 'old', daemonUrl: url }
        },
      },
      PATH,
      port,
    )
    await until(() => received.some((message) => message.type === 'open'))
    expect(stale).toEqual([undefined, 'old'])
    // (undici may resend a refused handshake on its own; the relay asks for a new session once.)
    expect(seen.at(-1)).toBe('Bearer new')
    expect(seen.filter((header) => header === 'Bearer new')).toHaveLength(1)
    current = 'unused'
  })

  it('reaches a direct machine only through its pinned certificate, never sending the token elsewhere', async () => {
    const pinned = await daemon({ tls: CERT_A })
    const { port, received, until } = page()
    await relayMachineSocket({ sessionFor: async () => ({ token: 'good', daemonUrl: pinned.url }), dispatcher: () => pinnedFetch(CERT_A.fingerprint).dispatcher }, PATH, port)
    await until(() => received.some((message) => message.type === 'open'))

    const impostor = await daemon({ tls: CERT_B })
    const other = page()
    await relayMachineSocket({ sessionFor: async () => ({ token: 'good', daemonUrl: impostor.url }), dispatcher: () => pinnedFetch(CERT_A.fingerprint).dispatcher }, PATH, other.port)
    await other.until(() => other.received.some((message) => message.type === 'close'))
    expect(impostor.seen).toEqual([])
  })

  it('opens only terminal sockets', async () => {
    const { port, received } = page()
    await relayMachineSocket({ sessionFor: async () => ({ token: 'good', daemonUrl: 'http://127.0.0.1:1' }) }, '/api/settings', port)
    expect(received).toEqual([{ type: 'close', code: 1011, reason: 'not a socket this app opens' }])
  })
})
