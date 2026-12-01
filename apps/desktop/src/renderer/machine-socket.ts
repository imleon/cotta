import type { CottaTransport } from '@cotta/ui'
import type { MachineSocketControl, MachineSocketHandlers } from '../shared/machines.js'

type Open = (handlers: MachineSocketHandlers) => MachineSocketControl

/**
 * A `WebSocket` for the shared UI whose connection is the main process's (it holds the machine's session). It covers
 * what the UI uses: readyState, the on* handlers, send, close and binary messages as ArrayBuffers.
 */
export class RelayedSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = RelayedSocket.CONNECTING
  binaryType: BinaryType = 'arraybuffer'
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  private readonly control: MachineSocketControl

  constructor(open: Open) {
    this.control = open({
      onOpen: () => {
        if (this.readyState !== RelayedSocket.CONNECTING) return
        this.readyState = RelayedSocket.OPEN
        this.onopen?.(new Event('open'))
      },
      onMessage: (data) => {
        if (this.readyState === RelayedSocket.OPEN) this.onmessage?.(new MessageEvent('message', { data }))
      },
      onClose: (code, reason) => this.closed(code, reason),
    })
  }

  send(data: string): void {
    if (this.readyState !== RelayedSocket.OPEN) throw new Error('The socket is not open')
    this.control.send(data)
  }

  close(): void {
    if (this.readyState >= RelayedSocket.CLOSING) return
    this.readyState = RelayedSocket.CLOSING
    this.control.close()
    // As a browser's socket does: the close event comes after this call returns.
    setTimeout(() => this.closed(1000, ''), 0)
  }

  private closed(code: number, reason: string): void {
    if (this.readyState === RelayedSocket.CLOSED) return
    this.readyState = RelayedSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code, reason, wasClean: code === 1000 }))
  }
}

/** A machine's transport with WebSockets relayed by the main process. */
export function withRelayedSockets(
  transport: CottaTransport,
  machineId: string,
  openSocket: (machineId: string, path: string, handlers: MachineSocketHandlers) => MachineSocketControl,
): CottaTransport {
  return { ...transport, webSocket: (path) => new RelayedSocket((handlers) => openSocket(machineId, path, handlers)) as unknown as WebSocket }
}
