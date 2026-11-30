import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useMachineApi } from '../client/machine-scope'
import { type SessionSignals, sessionSignals } from './session-query-refresh'

type OpenSession = { projectId: string; sessionId: string }

/**
 * Keeps the panes of one machine other than the shell's own up to date: a list stream for that machine's open
 * sessions, which delivers each its Timeline signals and reports the projects that changed (so the shell refreshes
 * those panes' summaries). Mount it inside that machine's scope. The shell's own machine needs none: its sessions ride
 * the shell's stream, which also drives the sidebar.
 */
export function MachineSessionSignals({ sessions, onSignals }: { sessions: readonly OpenSession[]; onSignals: (signals: SessionSignals[], changedProjectIds: string[]) => void }) {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const onSignalsRef = useRef(onSignals)
  onSignalsRef.current = onSignals
  const sessionsKey = sessions.map(({ projectId, sessionId }) => `${projectId}\0${sessionId}`).join('\n')
  // The stream reconnects only when the set of open sessions changes, which sessionsKey stands for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessions is represented by sessionsKey
  useEffect(() => {
    if (sessions.length === 0) return
    const events = api.connectListVersions(
      (event) => {
        const signals = sessions.map(({ sessionId }) => sessionSignals(event, sessionId))
        // Subagent trees are read by the Timeline inside this machine's scope, so they live in its cache.
        for (const { sessionId, invalidateSubagents } of signals) if (invalidateSubagents) void queryClient.invalidateQueries({ queryKey: ['turn-subagents-tree', sessionId] })
        const changed = [...new Set([...event.projectVersions, ...event.sessionVersions, ...event.sessionChanges].map(({ projectId }) => projectId))]
        onSignalsRef.current(signals, changed)
      },
      undefined,
      sessions,
    )
    return () => events.close()
  }, [api, queryClient, sessionsKey])
  return null
}
