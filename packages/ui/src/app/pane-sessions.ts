import type { ProjectSummary, SessionSummary } from '@cotta/shared'
import { useQueries } from '@tanstack/react-query'
import { machineSessionKey, useMachineScopes } from '../client/machine-scope'

export type PaneSessionRef = { machineId: string; projectId: string; sessionId: string }
export type PaneSessionInfo = { project: ProjectSummary | null; session: SessionSummary | null }

export const paneSessionQueryKeys = {
  all: ['pane-session'] as const,
  project: (machineId: string, projectId: string) => ['pane-session', machineId, projectId] as const,
  session: (machineId: string, projectId: string, sessionId: string) => ['pane-session', machineId, projectId, sessionId] as const,
}

/**
 * Summaries of sessions shown in panes other than the focused one. The focused pane reads the shell's selection; the
 * others may belong to collapsed or unloaded projects (for example after a reload restores the layout), or to another
 * machine, so each asks its own machine for its own session. Results are keyed by `machineSessionKey`. Invalidate
 * `paneSessionQueryKeys.project` when a list stream reports a change there.
 */
export function usePaneSessionInfo(sessions: readonly PaneSessionRef[]): Map<string, PaneSessionInfo> {
  const scopes = useMachineScopes()
  const known = sessions.filter(({ machineId }) => scopes.has(machineId))
  const results = useQueries({
    queries: known.map(({ machineId, projectId, sessionId }) => ({
      queryKey: paneSessionQueryKeys.session(machineId, projectId, sessionId),
      queryFn: async (): Promise<PaneSessionInfo> => {
        const api = scopes.get(machineId)!.api
        const response = await api.queryProjectSessions([{ projectId, limit: 1, selectedSessionId: sessionId }])
        const window = response.sessionsByProject[projectId]
        return {
          project: window?.project ?? null,
          session: window?.selectedSessionDetail ?? window?.sessions.find((session) => session.id === sessionId) ?? null,
        }
      },
      retry: false,
    })),
  })
  const info = new Map<string, PaneSessionInfo>()
  known.forEach(({ machineId, sessionId }, index) => {
    const data = results[index]?.data
    if (data) info.set(machineSessionKey(machineId, sessionId), data)
  })
  return info
}
