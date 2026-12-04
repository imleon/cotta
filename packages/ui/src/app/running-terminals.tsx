import type { TerminalInfo } from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useMachineApi } from '../client/machine-scope'
import { terminalTitle } from './terminal-panel'

/** How often an online machine's terminals are listed again (also on window focus, and after Close). */
const REFRESH_MS = 15_000

export const terminalsQueryKey = ['terminals'] as const

/**
 * The terminals running on a machine that no tab in this window shows: left by another window or device, or by a tab
 * whose layout was lost. A terminal runs until it is closed or its shell exits, so each can be opened again (taking
 * it over from wherever else it is attached) or closed (ending its shell). Nothing shows when there are none.
 */
export function RunningTerminals({ online, openTerminalIds, onOpen }: { online: boolean; openTerminalIds: ReadonlySet<string>; onOpen: (terminal: TerminalInfo) => void }) {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const [closing, setClosing] = useState<ReadonlySet<string>>(new Set())
  const terminals = useQuery({ queryKey: terminalsQueryKey, queryFn: api.listTerminals, retry: false, enabled: online, refetchInterval: online ? REFRESH_MS : false })
  // A tab closed here (its shell ended) or opened leaves this list stale until it is listed again.
  const openKey = [...openTerminalIds].sort().join(',')
  const listedFor = useRef(openKey)
  useEffect(() => {
    if (listedFor.current === openKey) return
    listedFor.current = openKey
    if (online) void queryClient.invalidateQueries({ queryKey: terminalsQueryKey })
  }, [online, openKey, queryClient])
  const running = (terminals.data ?? []).filter((terminal) => !openTerminalIds.has(terminal.id) && !closing.has(terminal.id))
  if (!online || running.length === 0) return null

  async function close(terminal: TerminalInfo) {
    setClosing((current) => new Set(current).add(terminal.id))
    try {
      await api.closeTerminal(terminal.id)
    } finally {
      await queryClient.invalidateQueries({ queryKey: terminalsQueryKey })
      setClosing((current) => {
        const next = new Set(current)
        next.delete(terminal.id)
        return next
      })
    }
  }

  return (
    <section className="running-terminals" aria-label="Running terminals">
      <h3 className="running-terminals-title">Running terminals</h3>
      <ul>
        {running.map((terminal) => (
          <li key={terminal.id} className="running-terminal">
            <span className="running-terminal-name" title={terminal.cwd}>
              {terminalTitle(terminal.cwd, null)}
            </span>
            <span className="running-terminal-detail">{terminal.attached ? 'open elsewhere' : `since ${startedLabel(terminal.createdAtMs)}`}</span>
            <button type="button" className="machine-node-action" onClick={() => onOpen(terminal)} title={terminal.attached ? 'Open here (it closes where it is open now)' : 'Open in a tab'}>
              Open
            </button>
            <button type="button" className="machine-node-action" onClick={() => void close(terminal)} title="Close (ends its shell)" aria-label={`Close the terminal in ${terminal.cwd}`}>
              Close
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** `14:05` today, `Mar 3` before. */
function startedLabel(createdAtMs: number, now = Date.now()): string {
  const started = new Date(createdAtMs)
  const today = new Date(now)
  return started.toDateString() === today.toDateString()
    ? started.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : started.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
