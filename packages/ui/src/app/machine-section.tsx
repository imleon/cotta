import { type ListVersionsEvent, type MachineCompatibility, machineCompatibility, type ProjectSessionSearchResult, type ProjectSummary, type SessionSummary, type TerminalInfo } from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type MutableRefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PaginationCursorStaleError } from '../api'
import { type MachineStatus, useMachineApi } from '../client/machine-scope'
import { type DraggedSession, RailPanesProvider } from '../layout/session-drag'
import { FolderPicker } from './folder-picker'
import { RunningTerminals } from './running-terminals'
import { ProjectListSkeleton, ProjectSessionRail, RailActionsProvider, useProjectSessionData } from './session-history'
import {
  acknowledgeListRefresh,
  createListVersionState,
  markSessionSearchCacheStale,
  type ProjectRefreshResult,
  planListVersionEvent,
  refreshProjectsWindow,
  refreshVisibleProjectSessions,
  relocatedSelectedSession,
  removeProjectSessionFromCache,
  removeSessionFromSearchCache,
  resetSessionSearchCache,
  type SessionSignals,
  selectedSessionFromRailCache,
  sessionQueryKeys,
  shouldClearMissingSelection,
} from './session-query-refresh'
import type { ToastState } from './turn-composer'

const NO_TERMINALS: ReadonlySet<string> = new Set()

export type OpenSession = { projectId: string; sessionId: string }
type RailSelection = { projectId: string; sessionId: string }

/**
 * The workbench's selection intents, shared by every machine: each user navigation begins one, and work that finishes
 * after a newer intent began (a refresh, a URL resolution) leaves the selection alone.
 */
export type SelectionIntents = {
  current: MutableRefObject<number>
  begin(): number
  /** A session the focused pane just created; the list may not show it yet, so it is not cleared as missing. */
  pendingCreated: MutableRefObject<RailSelection | null>
}

/** Changes to the selection made on behalf of this machine (reconciling it with this machine's lists). */
export type MachineSelectionActions = {
  selectSession(projectId: string, sessionId: string): void
  selectProject(projectId: string): void
  clearSelection(): void
  setSelectedSessionId(sessionId: string | null): void
}

/** What the selected machine tells the workbench about the selection, for the focused pane and the window title. */
export type MachineSelectionView = {
  machineId: string
  project: ProjectSummary | undefined
  session: SessionSummary | undefined
  loading: boolean
  error: unknown
  refreshingLists: boolean
}

/** What the workbench asks of a machine's section. */
export type MachineSectionHandle = {
  refreshVisibleWindows(projectIds?: string[], sessionIdOverride?: string | null, selectedSessionProjectIds?: string[]): Promise<Map<string, ProjectRefreshResult>>
  forkSession(projectId: string, sessionId: string, upToMessageId?: string): Promise<unknown>
}

export type MachineSectionProps = {
  machine: { id: string; label: string; detail?: string; status: MachineStatus }
  /** Shows the machine as a node above its projects; off when the workbench has one machine. */
  showHeader: boolean
  /** The selection, while it is on this machine. */
  selected: { projectId: string | null; sessionId: string | null } | null
  /** This machine's sessions open in panes, the focused pane's first. */
  openSessions: readonly OpenSession[]
  intents: SelectionIntents
  actions: MachineSelectionActions
  /** A search result opened on this machine before its lists caught up: shown in the rail until they do. */
  railContext: { project: ProjectSessionSearchResult['project']; session: ProjectSessionSearchResult['session'] } | null
  highlighted: RailSelection | null
  panes: { split: boolean; canOpenInSplit: boolean; openInSplit(session: DraggedSession): void }
  onSelectProject(projectId: string): void
  onSelectSession(projectId: string, sessionId: string): void
  onHighlight(session: RailSelection): void
  onHighlightedSeen(): void
  /** Timeline signals for this machine's open sessions, and the projects that changed (for panes' summaries). */
  onSignals(signals: readonly SessionSignals[], changedProjectIds: readonly string[]): void
  onRestarted(sessionId: string): void
  onToast(toast: ToastState): void
  onView(view: MachineSelectionView | null): void
  handleRef(handle: MachineSectionHandle | null): void
  onOpenMachine?: () => void
  /** Opens a terminal on this machine in a directory (null: home); absent when the host has no terminals. */
  onOpenTerminal?: (cwd: string | null) => void
  /** Opens a tab on a terminal already running on this machine; absent when the host has no terminals. */
  onOpenRunningTerminal?: (terminal: TerminalInfo) => void
  /** The terminals of this machine that a tab in this window shows. */
  openTerminalIds?: ReadonlySet<string>
}

const STATUS_LABEL: Record<MachineStatus, string> = { online: 'Online', connecting: 'Connecting', offline: 'Disconnected', attention: 'Needs attention' }

/** A machine node without a section yet (never connected): its name and status; opening it shows its setup. */
export function MachineNode({ label, status, onOpen }: { label: string; status: MachineStatus; onOpen?: () => void }) {
  return (
    <div className="machine-node">
      <button type="button" className="machine-node-header" onClick={onOpen} disabled={!onOpen} title={`${label} (${STATUS_LABEL[status]})`}>
        <span className={`machine-node-status ${status}`} aria-hidden="true" />
        <span className="machine-node-label">{label}</span>
        <span className="sr-only">, {STATUS_LABEL[status]}</span>
      </button>
    </div>
  )
}

/**
 * One machine in the sidebar: its node, projects and sessions, and the list stream that keeps them — and its open
 * panes — current. Mounted inside that machine's scope for as long as the machine is listed, so switching between
 * machines never reloads a list or a pane. The selection is the workbench's; while it is on this machine this section
 * resolves it against its lists and reports the selected project and session (`onView`).
 */
export function MachineSection(props: MachineSectionProps) {
  const { machine, selected, openSessions, intents, actions } = props
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const selectedProjectId = selected?.projectId ?? null
  const selectedSessionId = selected?.sessionId ?? null
  const { projectsQuery, projectList, selectedProjectSessionsQuery } = useProjectSessionData({ selectedProjectId, selectedSessionId })
  const sessionPins = useQuery({ queryKey: sessionQueryKeys.sessionPins, queryFn: api.fetchSessionPins, retry: false })
  // Shared with Settings (same key in this machine's cache), so the version there and the notice here agree.
  const buildInfo = useQuery({ queryKey: ['build-info'], queryFn: api.fetchBuildInfo, retry: false, enabled: machine.status === 'online' })
  const compatibility = buildInfo.data ? machineCompatibility(buildInfo.data.apiVersion) : 'ok'
  const [expanded, setExpanded] = useState(true)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [refreshingLists, setRefreshingLists] = useState(false)
  const [listUpdatesReconnecting, setListUpdatesReconnecting] = useState(false)
  const [visibleSessionStates, setVisibleSessionStates] = useState<Record<string, { generation: number; loading: boolean; error: boolean }>>({})
  const [visibleProjectIds, setVisibleProjectIds] = useState<string[]>([])
  const listVersionStateRef = useRef(createListVersionState())
  const visibleSessionGenerationsRef = useRef(new Map<string, number>())
  const projectLoadMoreInFlightRef = useRef(false)
  // The latest callbacks from the workbench, for work that completes after the render that started it.
  const propsRef = useRef(props)
  propsRef.current = props

  const detail = selectedProjectSessionsQuery.data
  // Loaded projects are read live so renames and worktree changes reach the header at once; the detail is the context
  // when the selected project is outside the loaded pages.
  const selectedProject = selectedProjectId ? (projectList.find((project) => project.id === selectedProjectId) ?? detail?.project) : undefined
  const selectedSession = selectedSessionId
    ? (detail?.sessions.find((session) => session.id === selectedSessionId) ??
      detail?.selectedSessionDetail ??
      selectedSessionFromRailCache(queryClient, selectedProjectId, selectedSessionId) ??
      sessionPins.data?.pins.find((pin) => pin.project.id === selectedProjectId && pin.session.id === selectedSessionId)?.session)
    : undefined
  const isSelected = selected !== null
  const detailLoading = selectedProjectSessionsQuery.isLoading
  const detailError = selectedProjectSessionsQuery.isError ? (selectedProjectSessionsQuery.error ?? new Error('unknown error')) : null
  // Reported before paint, so the focused pane never shows another machine's selection for a frame.
  useLayoutEffect(() => {
    propsRef.current.onView(isSelected ? { machineId: machine.id, project: selectedProject, session: selectedSession, loading: detailLoading, error: detailError, refreshingLists } : null)
  }, [isSelected, machine.id, selectedProject, selectedSession, detailLoading, detailError, refreshingLists])

  const reconcileSelection = useCallback(
    (snapshot: { intentId: number; projectId: string | null; sessionId: string | null }, outcomes: Map<string, ProjectRefreshResult>) => {
      if (intents.current.current !== snapshot.intentId || selectedProjectId !== snapshot.projectId || selectedSessionId !== snapshot.sessionId) return
      if (!snapshot.projectId) return
      const selectedProjectOutcome = outcomes.get(snapshot.projectId)
      if (selectedProjectOutcome?.outcome === 'missing') {
        const projects = queryClient.getQueryData<{ pages: Array<{ projects: Array<{ id: string }> }> }>(sessionQueryKeys.projects)
        const nextProjectId = projects?.pages.flatMap((page) => page.projects).find((project) => project.id !== snapshot.projectId)?.id
        if (nextProjectId) actions.selectProject(nextProjectId)
        else actions.clearSelection()
        return
      }
      if (snapshot.sessionId) {
        if (selectedSessionFromRailCache(queryClient, snapshot.projectId, snapshot.sessionId)) intents.pendingCreated.current = null
        if (shouldClearMissingSelection({ projectId: snapshot.projectId, sessionId: snapshot.sessionId }, selectedProjectOutcome, intents.pendingCreated.current)) {
          intents.begin()
          actions.setSelectedSessionId(null)
        }
      }
    },
    [actions, intents, queryClient, selectedProjectId, selectedSessionId],
  )

  const refreshVisibleWindows = useCallback(
    async (projectIds = visibleProjectIds, sessionIdOverride?: string | null, selectedSessionProjectIds: string[] = []) => {
      const targetProjectIds = [...new Set([...projectIds, selectedProjectId, ...selectedSessionProjectIds].filter((projectId): projectId is string => Boolean(projectId)))]
      if (targetProjectIds.length === 0) return new Map<string, ProjectRefreshResult>()
      const snapshot = { intentId: intents.current.current, projectId: selectedProjectId, sessionId: sessionIdOverride ?? selectedSessionId }
      const generations: Record<string, number> = Object.fromEntries(
        targetProjectIds.map((projectId) => {
          const generation = (visibleSessionGenerationsRef.current.get(projectId) ?? 0) + 1
          visibleSessionGenerationsRef.current.set(projectId, generation)
          return [projectId, generation]
        }),
      )
      setVisibleSessionStates((current) => ({
        ...current,
        ...Object.fromEntries(targetProjectIds.map((projectId) => [projectId, { generation: generations[projectId], loading: true, error: false }])),
      }))
      const settle = (error: boolean) =>
        setVisibleSessionStates((current) => {
          const next = { ...current }
          for (const projectId of targetProjectIds) {
            if (next[projectId]?.generation !== generations[projectId]) continue
            next[projectId] = { generation: generations[projectId] ?? 0, loading: false, error }
          }
          return next
        })
      try {
        const outcomes = await refreshVisibleProjectSessions(queryClient, api, {
          selectedProjectId: snapshot.projectId,
          selectedSessionId: snapshot.sessionId,
          selectedSessionProjectIds,
          visibleProjectIds: targetProjectIds,
        })
        const selectionStillCurrent = intents.current.current === snapshot.intentId && selectedProjectId === snapshot.projectId && selectedSessionId === snapshot.sessionId
        const relocatedSession = selectionStillCurrent && snapshot.projectId && snapshot.sessionId ? relocatedSelectedSession(outcomes, snapshot.projectId, snapshot.sessionId) : null
        if (relocatedSession) {
          intents.begin()
          actions.selectSession(relocatedSession.projectId, relocatedSession.id)
        } else {
          reconcileSelection(snapshot, outcomes)
        }
        settle(false)
        return outcomes
      } catch (error) {
        console.error('visible-sessions:refresh failed', error)
        settle(true)
        return new Map<string, ProjectRefreshResult>()
      }
    },
    [actions, api, intents, queryClient, reconcileSelection, selectedProjectId, selectedSessionId, visibleProjectIds],
  )

  const refreshProjectsOnly = useCallback(async () => {
    const attempted = listVersionStateRef.current
    const outcome = await refreshProjectsWindow(queryClient, api)
    acknowledgeListRefresh(listVersionStateRef.current, attempted, { projects: outcome })
    return outcome
  }, [queryClient, api])

  async function forkSession(projectId: string, sessionId: string, upToMessageId?: string) {
    try {
      const fork = await api.forkSession(projectId, sessionId, upToMessageId)
      propsRef.current.onHighlight(fork)
      await refreshProjectsOnly()
      await refreshVisibleWindows([projectId])
      propsRef.current.onToast({ message: 'Fork created', tone: 'success' })
      return fork
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      propsRef.current.onToast({ message: `Failed to fork session: ${message}`, tone: 'error' })
      throw error
    }
  }

  const handleRef = props.handleRef
  const forkRef = useRef(forkSession)
  forkRef.current = forkSession
  useEffect(() => {
    handleRef({ refreshVisibleWindows, forkSession: (...args) => forkRef.current(...args) })
  }, [handleRef, refreshVisibleWindows])
  useEffect(() => () => handleRef(null), [handleRef])

  async function handlePinSession(sessionId: string, pinned: boolean) {
    try {
      await api.setSessionPinned(sessionId, pinned)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      props.onToast({ message: `Failed to ${pinned ? 'pin' : 'unpin'} session: ${message}`, tone: 'error' })
      throw error
    }
    props.onToast({ message: pinned ? 'Session pinned' : 'Session unpinned', tone: 'success' })
    void sessionPins.refetch()
  }

  async function handleRestartSession(sessionId: string) {
    const intentId = intents.begin()
    const projectId = selectedProjectId
    try {
      const result = await api.restartSessionRuntime(sessionId)
      if (intents.current.current !== intentId || selectedSessionId !== sessionId) return
      propsRef.current.onRestarted(sessionId)
      await refreshVisibleWindows(projectId ? [projectId] : [])
      if (intents.current.current !== intentId || selectedSessionId !== sessionId) return
      propsRef.current.onToast({ message: result.restarted ? 'Runtime restarted' : 'Runtime closed for CLI', tone: 'success' })
    } catch (error) {
      if (intents.current.current !== intentId) throw error
      const message = error instanceof Error ? error.message : String(error)
      propsRef.current.onToast({ message: `Failed to restart runtime: ${message}`, tone: 'error' })
      throw error
    }
  }

  async function handleDeleteSession(projectId: string, sessionId: string, confirmationSessionId: string) {
    try {
      await api.deleteSession(projectId, sessionId, confirmationSessionId)
      removeProjectSessionFromCache(queryClient, projectId, sessionId)
      await resetSessionSearchCache(queryClient)
      if (selectedSessionId === sessionId) {
        intents.begin()
        actions.setSelectedSessionId(null)
      }
      await refreshProjectsOnly()
      await refreshVisibleWindows([projectId])
      await sessionPins.refetch()
      propsRef.current.onToast({ message: 'Session deleted', tone: 'success' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      propsRef.current.onToast({ message: `Failed to delete session: ${message}`, tone: 'error' })
      throw error
    }
  }

  async function handleRenameSession(projectId: string, sessionId: string, title: string) {
    try {
      await api.renameSession(projectId, sessionId, title)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      props.onToast({ message: `Failed to rename session: ${message}`, tone: 'error' })
      throw error
    }
    try {
      const outcomes = await refreshVisibleWindows([projectId])
      const pins = await sessionPins.refetch()
      const refreshed = outcomes.get(projectId)
      if (!refreshed || refreshed.outcome === 'missing' || pins.isError) {
        propsRef.current.onToast({ message: 'Session renamed, but lists could not be refreshed.', tone: 'error' })
        return
      }
      propsRef.current.onToast({ message: 'Session renamed', tone: 'success' })
    } catch (error) {
      console.error('session:rename refresh failed', error)
      propsRef.current.onToast({ message: 'Session renamed, but lists could not be refreshed.', tone: 'error' })
    }
  }

  const openSessionsKey = openSessions.map(({ projectId, sessionId }) => `${projectId}\0${sessionId}`).join('\n')
  // The stream reconnects only when the set of open sessions changes, which openSessionsKey stands for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: openSessions is represented by openSessionsKey
  useEffect(() => {
    const events = api.connectListVersions(
      (event: ListVersionsEvent) => {
        setListUpdatesReconnecting(false)
        const plan = planListVersionEvent(listVersionStateRef.current, event, {
          selectedProjectId,
          selectedSessionId,
          visibleProjectIds,
          openSessionIds: openSessions.map(({ sessionId }) => sessionId),
        })
        listVersionStateRef.current = plan.state
        if (plan.refreshProjects) void refreshProjectsOnly()
        if (plan.refreshProjects || event.sessionChanges.length > 0) markSessionSearchCacheStale(queryClient)
        for (const change of plan.removedSessions) {
          removeProjectSessionFromCache(queryClient, change.projectId, change.sessionId)
          removeSessionFromSearchCache(queryClient, change.sessionId)
        }
        if (plan.refreshPins) void sessionPins.refetch()
        for (const { sessionId, invalidateSubagents } of plan.sessionSignals) {
          if (invalidateSubagents) void queryClient.invalidateQueries({ queryKey: ['turn-subagents-tree', sessionId] })
        }
        propsRef.current.onSignals(
          plan.sessionSignals,
          [...event.projectVersions, ...event.sessionVersions, ...event.sessionChanges].map(({ projectId }) => projectId),
        )
        const { projectIds, selectedSessionProjectIds } = plan
        if (projectIds.length === 0) return
        const attempted = plan.state
        void refreshVisibleWindows(projectIds, undefined, selectedSessionProjectIds).then((sessions) => {
          acknowledgeListRefresh(listVersionStateRef.current, attempted, { sessions })
        })
      },
      () => setListUpdatesReconnecting(true),
      openSessions,
    )
    return () => events.close()
  }, [queryClient, refreshProjectsOnly, refreshVisibleWindows, selectedProjectId, selectedSessionId, visibleProjectIds, sessionPins.refetch, api.connectListVersions, openSessionsKey])

  useEffect(() => {
    if (visibleProjectIds.length === 0) return
    void refreshVisibleWindows()
  }, [refreshVisibleWindows, visibleProjectIds])

  useEffect(() => {
    function refreshIfVisible() {
      if (document.visibilityState === 'hidden') return
      void refreshProjectsOnly()
      void sessionPins.refetch()
      if (visibleProjectIds.length > 0) void refreshVisibleWindows()
    }
    const timer = window.setInterval(refreshIfVisible, 60_000)
    window.addEventListener('focus', refreshIfVisible)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshIfVisible)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [refreshProjectsOnly, refreshVisibleWindows, visibleProjectIds, sessionPins.refetch])

  async function handleRefreshLists() {
    if (refreshingLists) return
    setRefreshingLists(true)
    const attempted = listVersionStateRef.current
    try {
      await api.refreshProjects(selectedProjectId)
      await refreshProjectsOnly()
      await sessionPins.refetch()
      const sessions = await refreshVisibleWindows()
      acknowledgeListRefresh(listVersionStateRef.current, attempted, { sessions })
    } finally {
      setRefreshingLists(false)
    }
  }

  const { railContext, highlighted } = props
  const rail = projectsQuery.isLoading ? (
    <ProjectListSkeleton />
  ) : projectsQuery.isError ? (
    <div className="rail-empty error-text">Failed to load projects: {projectsQuery.error instanceof Error ? projectsQuery.error.message : 'unknown error'}</div>
  ) : (
    <ProjectSessionRail
      projects={projectList}
      pins={sessionPins.data?.pins}
      selectedProjectId={selectedProjectId}
      selectedSessionId={selectedSessionId}
      selectedProjectContext={railContext?.project.id === selectedProjectId ? railContext.project : selectedProject}
      selectedSessionSummary={railContext?.session.id === selectedSessionId ? railContext.session : selectedSession}
      highlightedSession={highlighted}
      projectsHasMore={projectsQuery.hasNextPage}
      projectsLoadingMore={projectsQuery.isFetchingNextPage}
      refreshingProjects={refreshingLists}
      listUpdatesReconnecting={listUpdatesReconnecting}
      onLoadMoreProjects={() => {
        if (projectLoadMoreInFlightRef.current || !projectsQuery.hasNextPage || projectsQuery.isFetchingNextPage) return
        projectLoadMoreInFlightRef.current = true
        void projectsQuery
          .fetchNextPage({ throwOnError: true })
          .catch((error) => {
            if (error instanceof PaginationCursorStaleError) return refreshProjectsWindow(queryClient, api)
          })
          .finally(() => {
            projectLoadMoreInFlightRef.current = false
          })
      }}
      onRefreshProjects={handleRefreshLists}
      visibleSessionStates={visibleSessionStates}
      onVisibleProjectIdsChange={setVisibleProjectIds}
      onSelectProject={props.onSelectProject}
      onSelectSession={props.onSelectSession}
      onDeleteSession={handleDeleteSession}
      onRenameSession={handleRenameSession}
      onPinSession={handlePinSession}
      onForkSession={forkSession}
      onRestartSession={handleRestartSession}
      onSessionCursorStale={(projectId) => {
        void refreshVisibleWindows([projectId])
      }}
      onHighlightedSessionSeen={props.onHighlightedSeen}
    />
  )
  const railPanes = {
    machineId: machine.id,
    openSessionIds: new Set(openSessions.map(({ sessionId }) => sessionId)),
    split: props.panes.split,
    canOpenInSplit: props.panes.canOpenInSplit,
    openInSplit: (session: DraggedSession) => props.panes.openInSplit({ ...session, machineId: machine.id }),
  }
  const railActions = { openTerminal: props.onOpenTerminal, startInFolder: () => setPickingFolder(true) }
  const content = (
    <RailPanesProvider value={railPanes}>
      {props.onOpenRunningTerminal ? <RunningTerminals online={machine.status === 'online'} openTerminalIds={props.openTerminalIds ?? NO_TERMINALS} onOpen={props.onOpenRunningTerminal} /> : null}
      <RailActionsProvider value={railActions}>{rail}</RailActionsProvider>
      {pickingFolder ? (
        <FolderPicker
          machineLabel={props.showHeader ? machine.label : null}
          onClose={() => setPickingFolder(false)}
          onPick={(folder) => {
            setPickingFolder(false)
            // A folder with no sessions is an empty project on the daemon; its first session is drafted in the pane.
            props.onSelectProject(folder.projectId)
          }}
        />
      ) : null}
    </RailPanesProvider>
  )
  if (!props.showHeader) return content
  return (
    <div className="machine-node" data-selected={isSelected ? 'true' : undefined}>
      <div className="machine-node-row">
        <button
          type="button"
          className="machine-node-header"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
          title={`${machine.label}${machine.detail ? ` · ${machine.detail}` : ''} (${STATUS_LABEL[machine.status]})`}
        >
          <span className="machine-node-chevron" aria-hidden="true" data-open={expanded ? 'true' : 'false'} />
          <span className={`machine-node-status ${machine.status}`} aria-hidden="true" />
          <span className="machine-node-label">{machine.label}</span>
          <span className="sr-only">, {STATUS_LABEL[machine.status]}</span>
        </button>
        {props.onOpenTerminal ? (
          <button type="button" className="machine-node-action" data-quiet="true" onClick={() => props.onOpenTerminal?.(null)} title={`Open a terminal on ${machine.label}`}>
            Terminal
          </button>
        ) : null}
        {props.onOpenMachine ? (
          <button type="button" className="machine-node-action" data-quiet={machine.status === 'online' ? 'true' : undefined} onClick={props.onOpenMachine}>
            Details
          </button>
        ) : null}
      </div>
      {compatibility !== 'ok' ? <CompatibilityNotice compatibility={compatibility} label={machine.label} version={buildInfo.data?.version} /> : null}
      {expanded ? <div className="machine-node-projects">{content}</div> : null}
    </div>
  )
}

/** A machine whose Cotta this app cannot fully work with: says which side to update. */
function CompatibilityNotice({ compatibility, label, version }: { compatibility: Exclude<MachineCompatibility, 'ok'>; label: string; version: string | undefined }) {
  return (
    <p className="machine-node-notice" role="status">
      {compatibility === 'machine_too_old'
        ? `${label} runs an older Cotta${version ? ` (${version})` : ''} than this app works with. Update it from its tab in Settings.`
        : `${label} runs a newer Cotta${version ? ` (${version})` : ''} than this app knows. Update this app.`}
    </p>
  )
}
