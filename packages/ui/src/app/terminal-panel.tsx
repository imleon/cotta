import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CottaApi } from '../api'
import { useMachineScopes } from '../client/machine-scope'

const TERMINAL_RESIZE_DEBOUNCE_MS = 100

/** Close codes the daemon uses (terminal-websocket.ts): the shell is gone, or another window took the terminal. */
const CLOSE_ENDED = new Set([1000, 4404])
const CLOSE_TAKEN_OVER = 4000

type Phase =
  | { kind: 'waiting' }
  | { kind: 'starting' }
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'disconnected'; message: string }
  | { kind: 'ended'; message: string }
  | { kind: 'failed'; message: string }

export type TerminalPanelProps = {
  className?: string
  /** Shown (its tab is active and the tools area visible). A terminal starts the first time it is shown. */
  open?: boolean
  machineId: string
  /** Where the shell starts; null is the machine's home. */
  cwd: string | null
  /** The daemon's terminal this tab is attached to; null until one is started. */
  terminalId: string | null
  /** `machine:dir`, for the header. */
  title: string
  onTerminalId: (terminalId: string | null) => void
  /** Closes the tab; the panel hangs up its shell first. */
  onClose: () => void
  onConnectedChange?: (connected: boolean) => void
}

const THEME = {
  background: '#2b2b2b',
  foreground: '#cccccc',
  cursor: '#aeafad',
  cursorAccent: '#181818',
  selectionBackground: '#264f78',
  black: '#000000',
  red: '#cd3131',
  green: '#0dbc79',
  yellow: '#e5e510',
  blue: '#2472c8',
  magenta: '#bc3fbc',
  cyan: '#11a8cd',
  white: '#e5e5e5',
  brightBlack: '#666666',
  brightRed: '#cd3131',
  brightGreen: '#23d18b',
  brightYellow: '#f5f543',
  brightBlue: '#3b8eea',
  brightMagenta: '#d670d6',
  brightCyan: '#29b8db',
  brightWhite: '#e5e5e5',
}

/**
 * One terminal tab: a shell on a machine, started in a fixed directory when the tab is first shown and kept by the
 * daemon under an id the tab remembers. Hiding the tab or reloading the window leaves the shell running; showing it
 * again reattaches and replays recent output. Closing the tab hangs the shell up.
 */
export function TerminalPanel({ className, open = true, machineId, cwd, terminalId, title, onTerminalId, onClose, onConnectedChange }: TerminalPanelProps) {
  const api: CottaApi | undefined = useMachineScopes().get(machineId)?.api
  const hostRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<{ terminal: Terminal; fit: FitAddon } | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  // The tab's id restores the shell at mount; from then on this panel owns it (and reports changes up).
  const terminalIdRef = useRef(terminalId)
  const [attachedId, setAttachedId] = useState(terminalId)
  const callbacksRef = useRef({ onTerminalId, onConnectedChange })
  callbacksRef.current = { onTerminalId, onConnectedChange }
  const openRef = useRef(open)
  const startedRef = useRef(false)
  // A shell being created; a remount meanwhile waits for it rather than starting another.
  const creatingRef = useRef(false)
  const [phase, setPhase] = useState<Phase>({ kind: 'waiting' })
  const [inputFocused, setInputFocused] = useState(false)
  // Sends the current size once a new connection opens (set by the screen's effect).
  const resendSizeRef = useRef<() => void>(() => {})

  // The screen lives as long as the tab; connections come and go beneath it.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const terminal = new Terminal({
      fontFamily: getComputedStyle(host).fontFamily,
      fontSize: 12,
      fontWeight: '400',
      lineHeight: 1.15,
      letterSpacing: 0,
      cursorBlink: true,
      scrollback: 5000,
      theme: THEME,
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    xtermRef.current = { terminal, fit }
    const input = terminal.onData((data) => {
      const socket = socketRef.current
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
    })
    let sent: { cols: number; rows: number } | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let observed: { width: number; height: number } | null = null
    const sendSize = () => {
      timer = null
      const socket = socketRef.current
      if (socket?.readyState !== WebSocket.OPEN || !measured(terminal) || (sent?.cols === terminal.cols && sent.rows === terminal.rows)) return
      sent = { cols: terminal.cols, rows: terminal.rows }
      socket.send(JSON.stringify({ type: 'resize', ...sent }))
    }
    const observer = new ResizeObserver(([entry]) => {
      const size = entry?.contentRect
      if (!size || !openRef.current || (observed?.width === size.width && observed.height === size.height)) return
      observed = { width: size.width, height: size.height }
      fit.fit()
      if (timer === null) timer = setTimeout(sendSize, TERMINAL_RESIZE_DEBOUNCE_MS)
    })
    observer.observe(host)
    const onFocus = () => setInputFocused(true)
    const onBlur = (event: FocusEvent) => {
      if (!host.contains(event.relatedTarget as Node | null)) setInputFocused(false)
    }
    host.addEventListener('focusin', onFocus)
    host.addEventListener('focusout', onBlur)
    resendSizeRef.current = () => {
      sent = null
      sendSize()
    }
    return () => {
      if (timer !== null) clearTimeout(timer)
      observer.disconnect()
      host.removeEventListener('focusin', onFocus)
      host.removeEventListener('focusout', onBlur)
      input.dispose()
      // Leaving the window detaches; the shell keeps running on the machine until it is closed or exits (the sidebar
      // lists terminals no tab shows).
      const socket = socketRef.current
      socketRef.current = null
      socket?.close()
      terminal.dispose()
      xtermRef.current = null
      // Remounted (React may do so at will), the panel starts again: it reattaches to the same shell.
      startedRef.current = false
    }
  }, [])

  function attach(id: string) {
    if (!api || !xtermRef.current) return
    const { terminal } = xtermRef.current
    terminalIdRef.current = id
    setAttachedId(id)
    const previous = socketRef.current
    socketRef.current = null
    previous?.close()
    setPhase({ kind: 'connecting' })
    // The daemon replays recent output on every attachment.
    terminal.reset()
    const socket = api.connectTerminal(id)
    socket.binaryType = 'arraybuffer'
    socketRef.current = socket
    socket.onopen = () => {
      if (socketRef.current !== socket) return
      setPhase({ kind: 'connected' })
      callbacksRef.current.onConnectedChange?.(true)
      resendSizeRef.current()
    }
    socket.onmessage = (event) => {
      if (socketRef.current !== socket) return
      if (typeof event.data !== 'string') terminal.write(new Uint8Array(event.data as ArrayBuffer))
    }
    socket.onerror = () => {}
    socket.onclose = (event) => {
      if (socketRef.current !== socket) return
      socketRef.current = null
      callbacksRef.current.onConnectedChange?.(false)
      if (CLOSE_ENDED.has(event.code)) return ended('The shell exited.')
      if (event.code === CLOSE_TAKEN_OVER) return setPhase({ kind: 'disconnected', message: 'This terminal was opened in another window.' })
      setPhase({ kind: 'disconnected', message: 'The connection to the machine was lost.' })
      // A terminal the machine no longer has (its shell exited, or it was closed elsewhere) cannot be reconnected.
      void api
        .listTerminals()
        .then((terminals) => {
          if (!terminals.some((candidate) => candidate.id === id)) ended('This terminal has ended on the machine.')
        })
        .catch(() => {})
    }
  }

  function ended(message: string) {
    socketRef.current = null
    terminalIdRef.current = null
    setAttachedId(null)
    callbacksRef.current.onTerminalId(null)
    setPhase({ kind: 'ended', message })
  }

  async function start() {
    if (!api || !xtermRef.current) return
    const existing = terminalIdRef.current
    if (existing) return attach(existing)
    if (creatingRef.current) return
    creatingRef.current = true
    setPhase({ kind: 'starting' })
    const { terminal, fit } = xtermRef.current
    fit.fit()
    try {
      // Before the pane is laid out the screen measures a few columns; the daemon then starts at 80×24 and gets the real
      // size once it is known.
      const created = await api.createTerminal({ cwd, ...(measured(terminal) ? { cols: terminal.cols, rows: terminal.rows } : {}) })
      terminalIdRef.current = created.id
      callbacksRef.current.onTerminalId(created.id)
      attach(created.id)
    } catch (error) {
      setPhase({ kind: 'failed', message: error instanceof Error ? error.message : 'Could not start a terminal.' })
    } finally {
      creatingRef.current = false
    }
  }

  // Starts (or reattaches) the first time the tab is shown on a connected machine.
  // biome-ignore lint/correctness/useExhaustiveDependencies: start reads the latest props through refs; it runs once per machine connection.
  useEffect(() => {
    openRef.current = open
    if (open) requestAnimationFrame(() => xtermRef.current?.fit.fit())
    if (!open || !api || startedRef.current) return
    // A tick later, and only if still mounted: a mount React undoes at once never opens a socket of its own, which
    // would race the next one to the daemon and take the terminal over.
    const timer = setTimeout(() => {
      startedRef.current = true
      void start()
    }, 0)
    return () => clearTimeout(timer)
  }, [open, api])

  async function closeTab() {
    const id = terminalIdRef.current
    socketRef.current?.close()
    socketRef.current = null
    if (id && api) await api.closeTerminal(id).catch(() => {})
    callbacksRef.current.onConnectedChange?.(false)
    onClose()
  }

  const active = phase.kind === 'connecting' || phase.kind === 'connected'
  const message = !api ? 'This machine is not connected.' : 'message' in phase ? phase.message : phase.kind === 'starting' ? 'Starting a shell…' : null

  return (
    <aside className={`terminal-panel ${className ?? ''}`.trim()} data-connection={phase.kind} aria-label={`Terminal ${title}`} hidden={!open}>
      <header className="terminal-panel-header workspace-main-header workspace-panel-header">
        <div className="project-title-block" title={cwd ?? 'Home'}>
          <span className="terminal-panel-input-status" data-focused={inputFocused} role="img" aria-label={inputFocused ? 'Terminal input focused' : 'Terminal input unfocused'} />
          <span className="project-name">{title}</span>
          {phase.kind === 'connecting' ? <span className="terminal-panel-state">connecting…</span> : null}
        </div>
        <button type="button" className="workspace-pane-toggle" onClick={() => void closeTab()} aria-label="Close terminal" title="Close terminal (ends its shell)">
          ×
        </button>
      </header>
      <div className="terminal-panel-body">
        <div className="terminal-panel-screen" data-active={active ? 'true' : 'false'} data-input-focused={inputFocused}>
          {!active ? (
            <div className="terminal-panel-connect-card">
              {message ? <p className="terminal-panel-connect-status">{message}</p> : null}
              {phase.kind === 'disconnected' && attachedId ? (
                <button type="button" className="terminal-panel-connect" onClick={() => attach(attachedId)}>
                  Reconnect
                </button>
              ) : null}
              {phase.kind === 'ended' || phase.kind === 'failed' ? (
                <button
                  type="button"
                  className="terminal-panel-connect"
                  onClick={() => {
                    terminalIdRef.current = null
                    void start()
                  }}
                >
                  {phase.kind === 'ended' ? 'Start a new shell' : 'Try again'}
                </button>
              ) : null}
            </div>
          ) : null}
          <div ref={hostRef} className="terminal-panel-mount" aria-hidden={active ? undefined : true} />
        </div>
      </div>
    </aside>
  )
}

/** Whether the screen has a real size yet (not one fitted to a pane still being laid out, or hidden). */
function measured(terminal: { cols: number; rows: number }): boolean {
  return terminal.cols >= 20 && terminal.rows >= 5
}

/** A terminal tab's name: the machine (when there are several) and the directory's last part, `~` for home. */
export function terminalTitle(cwd: string | null, machineLabel: string | null): string {
  const dir = cwd === null ? '~' : cwd.replace(/\/+$/, '').split('/').pop() || '/'
  return machineLabel ? `${machineLabel}:${dir}` : dir
}
