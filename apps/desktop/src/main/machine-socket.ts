import { type Dispatcher, WebSocket } from 'undici'

/** The only WebSockets the page may open: a terminal's input and output. */
export const MACHINE_SOCKET_PATH = /^\/api\/terminals\/[0-9a-f-]{36}\/socket$/

/** How the page and the main process talk about one socket over a MessagePort. */
export type SocketFromPage = { type: 'send'; data: string } | { type: 'close' }
export type SocketToPage = { type: 'open' } | { type: 'message'; data: string | ArrayBuffer } | { type: 'close'; code: number; reason: string }

export type SocketMachine = {
  sessionFor(stale?: string): Promise<{ token: string; daemonUrl: string } | null>
  /** How to reach this machine, when not the default (a direct machine: only its pinned certificate). */
  dispatcher?(): Dispatcher
}

/** The page's end of the channel (Electron's `MessagePortMain`, or a stand-in in tests). */
export type PagePort = {
  postMessage(message: SocketToPage): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  on(event: 'close', listener: () => void): void
  start(): void
  close(): void
}

type Socket = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'addEventListener' | 'binaryType'>
export type SocketFactory = (url: string, init: { headers: Record<string, string>; dispatcher?: Dispatcher }) => Socket

const defaultFactory: SocketFactory = (url, init) => new WebSocket(url, init as ConstructorParameters<typeof WebSocket>[1])

/**
 * Opens a WebSocket to a machine for the page and relays it over `port`: the session token stays in this process, as
 * with the HTTP proxy, and a direct machine is reached only through its pinned certificate, checked before the
 * upgrade request (and its token) is sent. A socket refused before it opened is tried once more with a new session,
 * for a daemon that restarted since the last one was signed.
 */
export async function relayMachineSocket(machine: SocketMachine | undefined, path: string, port: PagePort, createSocket: SocketFactory = defaultFactory): Promise<void> {
  port.start()
  const fail = (reason: string) => {
    port.postMessage({ type: 'close', code: 1011, reason })
    port.close()
  }
  if (!MACHINE_SOCKET_PATH.test(path)) return fail('not a socket this app opens')
  if (!machine) return fail('machine not found')
  let socket: Socket | null = null
  let pageClosed = false
  port.on('message', (event) => {
    const message = event.data as SocketFromPage
    if (message?.type === 'send' && typeof message.data === 'string' && socket?.readyState === WebSocket.OPEN) socket.send(message.data)
    else if (message?.type === 'close') {
      pageClosed = true
      socket?.close()
    }
  })
  port.on('close', () => {
    pageClosed = true
    socket?.close()
  })

  const open = (session: { token: string; daemonUrl: string }, retried: boolean) => {
    if (pageClosed) return
    const url = `${session.daemonUrl.replace(/^http/, 'ws')}${path}`
    const current = createSocket(url, { headers: { Authorization: `Bearer ${session.token}` }, dispatcher: machine.dispatcher?.() })
    current.binaryType = 'arraybuffer'
    socket = current
    let opened = false
    current.addEventListener('open', () => {
      opened = true
      port.postMessage({ type: 'open' })
    })
    current.addEventListener('message', (event) => {
      const data = (event as { data: unknown }).data
      port.postMessage({ type: 'message', data: typeof data === 'string' ? data : (data as ArrayBuffer) })
    })
    current.addEventListener('close', (event) => {
      if (socket !== current) return
      const { code, reason } = event as { code: number; reason: string }
      if (!opened && !retried && !pageClosed) {
        void machine.sessionFor(session.token).then((next) => (next ? open(next, true) : fail('machine unavailable')))
        return
      }
      port.postMessage({ type: 'close', code, reason })
      port.close()
    })
  }

  const session = await machine.sessionFor()
  if (!session) return fail('machine unavailable')
  open(session, false)
}
