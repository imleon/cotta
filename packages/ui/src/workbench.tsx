import { type AppSettings, appSettingsSchema, type ListVersionsEvent, type ProjectSessionSearchMatch, type ProjectSessionSearchResult, type ProjectSummary, type SessionSummary } from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Group, Panel, Separator, usePanelRef } from 'react-resizable-panels'
import { PaginationCursorStaleError, TimelineSnapshotStaleError } from './api'
import { AgentsPage } from './app/agents-page'
import {
  APP_NAV_ITEMS,
  APP_SIDEBAR_COLLAPSE_WIDTH,
  APP_SIDEBAR_DEFAULT_WIDTH,
  APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY,
  APP_SIDEBAR_MIN_WIDTH,
  APP_SIDEBAR_WIDTH_STORAGE_KEY,
  AppLayout,
  type AppNavKey,
  AppSidebar,
  appNavKeyFromPath,
  appNavPath,
  chatPath,
  clampAppSidebarWidth,
  LEGACY_APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY,
  LEGACY_APP_SIDEBAR_WIDTH_STORAGE_KEY,
  type SessionLocation,
  sessionLocationFromPath,
  terminalOpenFromLocation,
} from './app/app-layout'
import { appsLayout, MAIN_AREA_MIN_WIDTH, mainAreaMinWidth, TOOLS_AREA_MIN_WIDTH } from './app/apps-layout'
import { MachineSessionSignals } from './app/machine-session-signals'
import { type PaneSessionRef, paneSessionQueryKeys, usePaneSessionInfo } from './app/pane-sessions'
import { ProjectListSkeleton, ProjectSessionRail, useProjectSessionSelection, WorktreeBadge } from './app/session-history'
import { SessionPane, type SessionPaneProps } from './app/session-pane'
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
  selectedSessionFromRailCache,
  type SessionSignals,
  sessionQueryKeys,
  shouldClearMissingSelection,
} from './app/session-query-refresh'
import { SessionSearchDialog } from './app/session-search-dialog'
import { SettingsPanel } from './app/settings-panel'
import { ShareManagementPanel } from './app/share-management-panel'
import { mostUrgentTabStatus } from './app/tab-status'
import { TOOLS_TAB_LABEL, ToolsArea, ToolsTabIcon } from './app/tools-area'
import type { ToastState } from './app/turn-composer'
import { WorkspacePaneToggleIcon } from './app/workspace-panel'
import { MachineScopeProvider, machineSessionKey, useMachineApi, useMachineScope, useMachineScopes } from './client/machine-scope'
import { useWorkbenchHost } from './host/workbench-host'
import { AreaView } from './layout/area-view'
import {
  AREA_MAX_PANES,
  type Area,
  activateTab,
  activeTab,
  addTab,
  closePane,
  closeTab,
  createArea,
  defaultIdFactory,
  focusedPane,
  focusPane,
  type PaneNode,
  paneForSession,
  panes,
  replaceActiveTab,
  type SessionTab,
  type SplitSide,
  setSplitSizes,
  splitPane,
} from './layout/layout-model'
import { readWorkbenchLayout, writeWorkbenchLayout } from './layout/layout-storage'
import { type DraggedSession, type DropZone, PaneDropTarget, type RailPanes, RailPanesProvider } from './layout/session-drag'
import { HostSlot, StablePortals, useStableHosts } from './layout/stable-host'
import type { TimelineControlSignal, TranscriptSignal } from './timeline'

const DEFAULT_SETTINGS: AppSettings = appSettingsSchema.parse({})

/**
 * A session pane with its own machine's settings (models, defaults) and signed-in user. Mount it inside that machine's
 * scope; for the shell's machine these are the shell's own queries.
 */
function MachineSessionPane(props: Omit<SessionPaneProps, 'settings' | 'githubLogin'>) {
  const api = useMachineApi()
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.fetchSettings, retry: false })
  const authSession = useQuery({ queryKey: ['auth-session'], queryFn: api.fetchAuthSession, retry: false })
  return <SessionPane {...props} settings={settings.data?.settings ?? DEFAULT_SETTINGS} githubLogin={authSession.data?.authenticated ? (authSession.data.user?.login ?? null) : null} />
}

function PlaceholderPage({ title }: { title: string }) {
  return (
    <section className="detail-panel app-placeholder-view" aria-label={title}>
      <div className="settings-section">
        <h2>{title}</h2>
        <p className="muted">Coming soon.</p>
      </div>
    </section>
  )
}

/** Project recorded on a `/` history entry by the URL sync; null means home (no Project). */
function historyProjectId(state: unknown): string | null {
  const projectId = (state as { projectId?: unknown } | null)?.projectId
  return typeof projectId === 'string' ? projectId : null
}

type SearchSelection = { kind: 'metadata'; result: ProjectSessionSearchResult } | { kind: 'message'; result: ProjectSessionSearchResult; match: ProjectSessionSearchMatch }

type SearchTarget = { kind: 'message'; turnId: string; messageUuid: string; blockIndex?: number; queryNonce: number } | { kind: 'jump-latest'; queryNonce: number }

function sessionTab(machineId: string, projectId: string | null, sessionId: string | null): SessionTab {
  return { kind: 'session', id: defaultIdFactory(), machineId, projectId, sessionId }
}

/** A project on one machine, as a key: two machines can hold the same project id. */
function machineProjectKey(machineId: string, projectId: string): string {
  return `${machineId}\0${projectId}`
}

const MACHINE_TERMINAL_TAB_ID = 'machine-terminal'

/** A tools area with its terminal tabs closed, for a host without terminals; null when nothing else is left. */
function withoutTerminals(area: Area): Area | null {
  let next: Area | null = area
  for (const pane of panes(area.root)) for (const tab of pane.tabs) if (tab.kind === 'terminal' && next) next = closeTab(next, pane.id, tab.id)
  return next
}

/**
 * The tab's remembered tools area, or Files and Changes. Opening the page with `?terminal=1` also shows the machine
 * terminal, added to the focused tools pane when the remembered layout has none.
 */
function initialToolsArea(stored: Area | null, withTerminal: boolean, terminalAvailable: boolean, machineId: string): Area {
  let area = stored && !terminalAvailable ? withoutTerminals(stored) : stored
  if (!area) {
    const files = createArea('tools', { kind: 'files', id: 'files' })
    const withChanges = addTab(files, files.focusedPaneId, { kind: 'changes', id: 'changes' }) ?? files
    area = activateTab(withChanges, withChanges.focusedPaneId, 'files')
  }
  if (!withTerminal) return area
  const terminalPane = panes(area.root).find((pane) => pane.tabs.some((tab) => tab.kind === 'terminal'))
  if (terminalPane) {
    const terminalTab = terminalPane.tabs.find((tab) => tab.kind === 'terminal')
    return terminalTab ? activateTab(focusPane(area, terminalPane.id), terminalPane.id, terminalTab.id) : area
  }
  return addTab(area, area.focusedPaneId, { kind: 'terminal', id: MACHINE_TERMINAL_TAB_ID, machineId, cwd: null }) ?? area
}

/** The workbench: Sidebar, main area with session panes, tools area, and the full-page views. Host-neutral (see `WorkbenchHost`). */
export function WorkspaceShell() {
  // The shell's own machine: its sidebar, selection and list stream. Panes may show sessions of other machines.
  const { machineId, api } = useMachineScope()
  const machineScopes = useMachineScopes()
  const host = useWorkbenchHost()
  const navigation = host.navigation
  const queryClient = useQueryClient()
  const [activeAppNav, setActiveAppNav] = useState<AppNavKey>(() => appNavKeyFromPath(navigation.location()))
  const [terminalConnected, setTerminalConnected] = useState(false)
  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: api.fetchSettings,
    retry: false,
  })
  const authSession = useQuery({ queryKey: ['auth-session'], queryFn: api.fetchAuthSession, retry: false })
  const sessionPins = useQuery({ queryKey: sessionQueryKeys.sessionPins, queryFn: api.fetchSessionPins, retry: false })
  const settings: AppSettings = settingsQuery.data?.settings ?? appSettingsSchema.parse({})
  const catalogMissing = settingsQuery.isSuccess && !settings.modelCatalog
  const authed = Boolean(authSession.data?.authenticated)
  const workspaceActive = activeAppNav === 'chat'
  const selection = useProjectSessionSelection({ selectInitialProject: false })
  const { selectedProjectId, selectedSessionId, clearSelection, selectProject, selectSession: selectSessionOwner, setSelectedSessionId } = selection
  const [sidebarWidth, setSidebarWidth] = useState(APP_SIDEBAR_DEFAULT_WIDTH)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const [shellSize, setShellSize] = useState({ width: 0, height: 0 })
  // This browser tab's remembered layout, read once; every part that does not validate falls back to its default.
  const [storedLayout] = useState(readWorkbenchLayout)
  // Tools area (Files, Changes, the machine terminal). It collapses rather than unmounts, so its tabs keep their state.
  const [terminalRequested] = useState(() => host.terminal && terminalOpenFromLocation(navigation.location()))
  const [toolsOpen, setToolsOpen] = useState(() => terminalRequested || (storedLayout.toolsOpen ?? false))
  const [toolsArea, setToolsArea] = useState<Area>(() => initialToolsArea(storedLayout.tools, terminalRequested, host.terminal, machineId))
  const toolsPanelRef = usePanelRef()
  // On a narrow screen the open tools area is an icon bar; the area itself shows as an overlay while this is set.
  const [toolsOverlayOpen, setToolsOverlayOpen] = useState(false)
  // The tools area renders once and moves between its docked panel and the overlay without remounting.
  const toolsHosts = useStableHosts()
  const toolsOverlayRef = useRef<HTMLDivElement | null>(null)
  const [projectChoiceOpen, setProjectChoiceOpen] = useState(false)
  const [refreshingLists, setRefreshingLists] = useState(false)
  const [listUpdatesReconnecting, setListUpdatesReconnecting] = useState(false)
  // Latest Timeline signals per open session (every pane gets its own, focused or not).
  const [transcriptSignals, setTranscriptSignals] = useState<Record<string, TranscriptSignal>>({})
  const [timelineControlSignals, setTimelineControlSignals] = useState<Record<string, TimelineControlSignal>>({})
  // Per-session restart counters; a session pane re-ensures its runtime and remounts its Timeline when its count changes.
  const [restartNonces, setRestartNonces] = useState<Record<string, number>>({})
  const [toast, setToast] = useState<ToastState | null>(null)
  // The catalog may be absent at boot when the active model provider's backend only authenticates after
  // the user connects it in Settings (server defers it). Whenever we're authenticated with no catalog yet,
  // fetch it once so the composer/Settings model menus aren't empty; refreshModelCatalog persists it, so
  // this self-heals after a connect succeeds. A failure means the backend is unreachable — surface it.
  useEffect(() => {
    if (!authed || !catalogMissing) return
    let cancelled = false
    api
      .refreshModelCatalog(null)
      .then((response) => {
        if (!cancelled) queryClient.setQueryData(['settings'], response)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const message = error instanceof Error ? error.message : String(error)
        setToast({ message: `Model catalog unavailable: ${message}. Open Settings → Default model to retry.`, tone: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [authed, catalogMissing, queryClient, api.refreshModelCatalog])
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchNavigation, setSearchNavigation] = useState<{ sessionId: string; anchorTurnId: string | null; target: SearchTarget | null } | null>(null)
  const [highlightedRailSession, setHighlightedRailSession] = useState<{ projectId: string; sessionId: string } | null>(null)
  const [selectedRailContext, setSelectedRailContext] = useState<{ project: ProjectSessionSearchResult['project']; session: ProjectSessionSearchResult['session'] } | null>(null)
  const [highlightedRailSeen, setHighlightedRailSeen] = useState(false)
  const [visibleSessionStates, setVisibleSessionStates] = useState<Record<string, { generation: number; loading: boolean; error: boolean }>>({})
  const [visibleProjectIds, setVisibleProjectIds] = useState<string[]>([])
  const sidebarWidthRef = useRef(APP_SIDEBAR_DEFAULT_WIDTH)
  const appLayoutRef = useRef<HTMLDivElement | null>(null)
  const lastExpandedSidebarWidthRef = useRef(APP_SIDEBAR_DEFAULT_WIDTH)
  const pendingSessionRequestRef = useRef(0)
  const pendingCreatedSelectionRef = useRef<{ projectId: string; sessionId: string } | null>(null)
  const listVersionStateRef = useRef(createListVersionState())
  const visibleSessionGenerationsRef = useRef(new Map<string, number>())
  const projectLoadMoreInFlightRef = useRef(false)
  const searchTriggerRef = useRef<HTMLButtonElement | null>(null)
  const searchQueryNonceRef = useRef(0)
  // Intent id of an in-flight URL → selection resolution; selection → URL sync waits while it is current.
  const urlResolvingIntentRef = useRef<number | null>(null)
  // Set by user navigation (showChat, session created); the URL sync in the same render pushes instead of replacing.
  const pushNextUrlRef = useRef(false)
  const [urlResolvedTick, setUrlResolvedTick] = useState(0)
  const applyLocationSessionRef = useRef<(location: SessionLocation | null) => Promise<void>>(async () => {})
  const urlTurnId = searchNavigation?.sessionId === selectedSessionId ? searchNavigation.anchorTurnId : null
  // The main area's panes. The focused pane always shows the shell's selection; other panes keep their own session.
  const [mainArea, setMainArea] = useState<Area>(() => storedLayout.main ?? createArea('main', sessionTab(machineId, null, null)))
  const mainPanes = panes(mainArea.root)
  // The latest layout, for callbacks that complete after the render that created them (a session created by a pane).
  const mainAreaRef = useRef(mainArea)
  mainAreaRef.current = mainArea
  // A restored layout waits for the URL's session to resolve before the selection drives the focused pane, so the
  // empty selection of the first render does not wipe the restored pane. Ends with the first resolution or selection.
  const restoringFocusedPaneRef = useRef(storedLayout.main !== null && sessionLocationFromPath(navigation.location().pathname) !== null)
  // Last known summaries, so a pane that is not focused can still title itself when its session is not in the rail cache.
  const knownSessionsRef = useRef(new Map<string, SessionSummary>())
  const knownProjectsRef = useRef(new Map<string, ProjectSummary>())
  // Selection → focused pane. A session already open in another pane is focused there instead of duplicated.
  useEffect(() => {
    if (restoringFocusedPaneRef.current) {
      if (!selectedSessionId && urlResolvedTick === 0) return
      restoringFocusedPaneRef.current = false
    }
    setMainArea((area) => {
      const current = activeTab(focusedPane(area))
      if (current.kind === 'session' && current.machineId === machineId && current.projectId === selectedProjectId && current.sessionId === selectedSessionId) return area
      const elsewhere = selectedSessionId ? paneForSession(area, machineId, selectedSessionId) : null
      if (elsewhere && elsewhere.id !== area.focusedPaneId) return focusPane(area, elsewhere.id)
      return replaceActiveTab(area, area.focusedPaneId, sessionTab(machineId, selectedProjectId, selectedSessionId)) ?? area
    })
  }, [machineId, selectedProjectId, selectedSessionId, urlResolvedTick])
  useEffect(() => {
    writeWorkbenchLayout({ main: mainArea, tools: toolsArea, toolsOpen })
  }, [mainArea, toolsArea, toolsOpen])
  // Every pane's session, focused first. The shell's list stream watches its own machine's and delivers each its
  // signals; each other machine with open panes gets a stream of its own (`MachineSessionSignals`).
  const allOpenSessions = useMemo(() => {
    const focused = mainArea.focusedPaneId
    return panes(mainArea.root)
      .sort((left, right) => (left.id === focused ? -1 : right.id === focused ? 1 : 0))
      .flatMap((pane) =>
        pane.tabs.flatMap((tab): PaneSessionRef[] =>
          tab.kind === 'session' && tab.projectId && tab.sessionId ? [{ machineId: tab.machineId, projectId: tab.projectId, sessionId: tab.sessionId }] : [],
        ),
      )
  }, [mainArea])
  const openSessions = useMemo(() => allOpenSessions.filter((session) => session.machineId === machineId).map(({ projectId, sessionId }) => ({ projectId, sessionId })), [allOpenSessions, machineId])
  const otherMachineSessions = useMemo(() => {
    const byMachine = new Map<string, { projectId: string; sessionId: string }[]>()
    for (const session of allOpenSessions) {
      if (session.machineId === machineId || !machineScopes.has(session.machineId)) continue
      byMachine.set(session.machineId, [...(byMachine.get(session.machineId) ?? []), { projectId: session.projectId, sessionId: session.sessionId }])
    }
    return byMachine
  }, [allOpenSessions, machineId, machineScopes])
  // Sessions in panes other than the focused one: each asks its machine for its own summary (title, status).
  const backgroundPaneSessions = useMemo(
    () =>
      panes(mainArea.root).flatMap((pane): PaneSessionRef[] => {
        const tab = activeTab(pane)
        return pane.id !== mainArea.focusedPaneId && tab.kind === 'session' && tab.projectId && tab.sessionId ? [{ machineId: tab.machineId, projectId: tab.projectId, sessionId: tab.sessionId }] : []
      }),
    [mainArea],
  )
  const backgroundPaneInfo = usePaneSessionInfo(backgroundPaneSessions)
  const openSessionsKey = openSessions.map(({ projectId, sessionId }) => `${projectId}\0${sessionId}`).join('\n')
  /** Timeline signals for open sessions, from any machine's stream. */
  const applySessionSignals = useCallback((signalMachineId: string, signals: readonly SessionSignals[]) => {
    for (const { sessionId, transcriptSignal, controlSignal } of signals) {
      const key = machineSessionKey(signalMachineId, sessionId)
      if (transcriptSignal) setTranscriptSignals((current) => ({ ...current, [key]: transcriptSignal }))
      if (controlSignal) setTimelineControlSignals((current) => ({ ...current, [key]: controlSignal }))
    }
  }, [])
  const backgroundPaneSessionsRef = useRef(backgroundPaneSessions)
  backgroundPaneSessionsRef.current = backgroundPaneSessions
  /** Background panes on `paneMachineId` whose project changed ask again for their summaries. */
  const refreshBackgroundPanes = useCallback(
    (paneMachineId: string, changedProjectIds: readonly string[]) => {
      const shown = new Set(backgroundPaneSessionsRef.current.flatMap((session) => (session.machineId === paneMachineId ? [session.projectId] : [])))
      for (const projectId of new Set(changedProjectIds)) {
        if (shown.has(projectId)) void queryClient.invalidateQueries({ queryKey: paneSessionQueryKeys.project(paneMachineId, projectId) })
      }
    },
    [queryClient],
  )
  const currentChatPath = chatPath(selectedSessionId ? { sessionId: selectedSessionId, turnId: urlTurnId } : null)
  useEffect(() => {
    void applyLocationSessionRef.current(sessionLocationFromPath(navigation.location().pathname))
    return navigation.onPop(() => {
      const location = navigation.location()
      const nav = appNavKeyFromPath(location)
      setActiveAppNav(nav)
      if (nav === 'chat') void applyLocationSessionRef.current(sessionLocationFromPath(location.pathname))
    })
  }, [navigation])
  // Runs after every render: user navigation pushes, derived selection changes (reconcile, jump to latest,
  // failed or superseded URL resolution) replace so history only holds places the user navigated to.
  // `/` entries record the selected Project so back/forward tells home apart from a pending new session.
  useEffect(() => {
    if (activeAppNav !== 'chat') return
    if (urlResolvingIntentRef.current !== null && urlResolvingIntentRef.current === pendingSessionRequestRef.current) return
    const push = pushNextUrlRef.current
    pushNextUrlRef.current = false
    const state = currentChatPath === '/' ? { projectId: selectedProjectId } : null
    const location = navigation.location()
    if (location.pathname === currentChatPath) {
      if (state && historyProjectId(location.state) !== state.projectId) navigation.replace(`${location.pathname}${location.search}${location.hash}`, state)
      return
    }
    navigation[push ? 'push' : 'replace'](`${currentChatPath}${location.search}`, state)
  })
  useEffect(() => {
    if (activeAppNav !== 'settings' || navigation.location().hash !== '#settings-account-heading') return
    requestAnimationFrame(() => document.getElementById('settings-account-heading')?.scrollIntoView({ block: 'start' }))
  }, [activeAppNav, navigation])
  function navigateAppNav(nextNav: AppNavKey) {
    if (nextNav === 'chat') beginNewConversation()
    navigation.push(appNavPath(nextNav))
    setActiveAppNav(nextNav)
  }

  async function handleLogout() {
    await api.logout()
    await authSession.refetch()
  }

  const beginSelectionIntent = useCallback((): number => {
    pendingCreatedSelectionRef.current = null
    const requestId = pendingSessionRequestRef.current + 1
    pendingSessionRequestRef.current = requestId
    return requestId
  }, [])

  function beginNewConversation() {
    beginSelectionIntent()
    setSelectedRailContext(null)
    selection.clearSelection()
  }

  function showChat() {
    pushNextUrlRef.current = true
    setActiveAppNav('chat')
  }

  /** The machine terminal is a single tools tab; opening it again just shows it. */
  function openTerminal() {
    if (!host.terminal) return
    setActiveAppNav('chat')
    setToolsArea((current) => {
      const existing = panes(current.root)
        .flatMap((pane) => pane.tabs.map((tab) => ({ pane, tab })))
        .find(({ tab }) => tab.kind === 'terminal')
      if (existing) return activateTab({ ...current, focusedPaneId: existing.pane.id }, existing.pane.id, existing.tab.id)
      return addTab(current, current.focusedPaneId, { kind: 'terminal', id: 'machine-terminal', machineId, cwd: null }) ?? current
    })
    setToolsOpen(true)
    setToolsOverlayOpen(true)
  }

  function toggleTerminal() {
    if (!terminalShown) openTerminal()
    else if (toolsMode === 'rail') setToolsOverlayOpen(false)
    else setToolsOpen(false)
  }

  /** The main-area header control: docked, it opens or closes the tools area; as an icon bar, it opens or closes the overlay. */
  function toggleTools() {
    if (toolsMode === 'rail') setToolsOverlayOpen((open) => !open)
    else setToolsOpen((open) => !open)
  }

  /** An icon in the tools bar: shows that tab in the overlay. */
  function showToolsTab(paneId: string, tabId: string) {
    setToolsArea((current) => activateTab(focusPane(current, paneId), paneId, tabId))
    setToolsOverlayOpen(true)
  }

  function closeSearch(cancelSelection = true) {
    if (cancelSelection) beginSelectionIntent()
    setSearchOpen(false)
    requestAnimationFrame(() => searchTriggerRef.current?.focus())
  }

  function openStats() {
    showChat()
    beginNewConversation()
  }

  function beginNewSession() {
    showChat()
    setSelectedRailContext(null)
    if (!selectedProjectId) {
      beginNewConversation()
      return
    }
    beginSelectionIntent()
    setSelectedSessionId(null)
  }

  function startPendingProject(projectId: string) {
    beginSelectionIntent()
    setSelectedRailContext(null)
    setProjectChoiceOpen(false)
    selection.selectProject(projectId)
  }

  /**
   * A pane's first turn created its session. The pane that created it shows it: through the selection (URL, rail)
   * when it still has focus, otherwise in place without taking focus from the pane the user moved to.
   */
  function handlePaneSessionCreated(paneId: string, projectId: string, sessionId: string) {
    if (mainAreaRef.current.focusedPaneId === paneId) {
      handleSessionCreated(projectId, sessionId)
      return
    }
    // A pane that is not focused keeps its machine (it may show another machine's session).
    const paneTab = panes(mainAreaRef.current.root).find((candidate) => candidate.id === paneId)
    const paneMachineId = paneTab ? (activeTab(paneTab) as SessionTab).machineId : machineId
    setMainArea((area) => {
      const next = replaceActiveTab(area, paneId, sessionTab(paneMachineId, projectId, sessionId))
      return next ? { ...next, focusedPaneId: area.focusedPaneId } : area
    })
    if (paneMachineId === machineId) void refreshVisibleWindows([projectId])
  }

  function handleSessionCreated(projectId: string, sessionId: string) {
    beginSelectionIntent()
    pushNextUrlRef.current = true
    setSelectedRailContext(null)
    pendingCreatedSelectionRef.current = { projectId, sessionId }
    selection.selectSession(projectId, sessionId)
  }

  function revealRailSession(projectId: string, sessionId: string) {
    if (sidebarCollapsed) expandAppSidebar()
    setHighlightedRailSession({ projectId, sessionId })
    setHighlightedRailSeen(false)
  }

  /** Fork from a pane: on the shell's machine it is highlighted in the rail; on another machine it is only created. */
  async function handlePaneFork(paneMachineId: string, projectId: string, sessionId: string, upToMessageId: string) {
    if (paneMachineId === machineId) return handleForkSession(projectId, sessionId, upToMessageId)
    const paneApi = machineScopes.get(paneMachineId)?.api
    if (!paneApi) throw new Error('That machine is not connected')
    try {
      const fork = await paneApi.forkSession(projectId, sessionId, upToMessageId)
      setToast({ message: 'Fork created', tone: 'success' })
      return fork
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to fork session: ${message}`, tone: 'error' })
      throw error
    }
  }

  async function handleForkSession(projectId: string, sessionId: string, upToMessageId?: string) {
    try {
      const fork = await api.forkSession(projectId, sessionId, upToMessageId)
      setHighlightedRailSession(fork)
      setHighlightedRailSeen(false)
      await refreshProjectsOnly()
      await refreshVisibleWindows([projectId])
      setToast({ message: 'Fork created', tone: 'success' })
      return fork
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to fork session: ${message}`, tone: 'error' })
      throw error
    }
  }

  useEffect(() => {
    if (!toast) return
    const timeout = window.setTimeout(() => setToast(null), 2200)
    return () => window.clearTimeout(timeout)
  }, [toast])

  useEffect(() => {
    if (!highlightedRailSession || !highlightedRailSeen) return
    const timeout = window.setTimeout(() => {
      setHighlightedRailSession(null)
      setHighlightedRailSeen(false)
    }, 2500)
    return () => window.clearTimeout(timeout)
  }, [highlightedRailSeen, highlightedRailSession])

  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
  }, [sidebarWidth])

  useEffect(() => {
    const appLayout = appLayoutRef.current
    if (!appLayout) return
    const update = () => {
      const bounds = appLayout.getBoundingClientRect()
      setShellSize({ width: bounds.width, height: bounds.height })
    }
    update()
    if (!('ResizeObserver' in window)) return
    const observer = new ResizeObserver(update)
    observer.observe(appLayout)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let storedExpandedValue: string | null = null
    try {
      storedExpandedValue = window.localStorage.getItem(APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY)
      if (storedExpandedValue === null) {
        storedExpandedValue = window.localStorage.getItem(LEGACY_APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY)
        if (storedExpandedValue !== null) window.localStorage.setItem(APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY, storedExpandedValue)
      }
      window.localStorage.removeItem(LEGACY_APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY)
    } catch {
      // ignore localStorage migration errors
    }
    const storedExpandedWidth = Number(storedExpandedValue)
    if (storedExpandedValue !== null && Number.isFinite(storedExpandedWidth)) {
      const expandedWidth = clampAppSidebarWidth(storedExpandedWidth)
      if (expandedWidth > APP_SIDEBAR_COLLAPSE_WIDTH) lastExpandedSidebarWidthRef.current = expandedWidth
    }

    let storedValue: string | null = null
    try {
      storedValue = window.localStorage.getItem(APP_SIDEBAR_WIDTH_STORAGE_KEY)
      if (storedValue === null) {
        storedValue = window.localStorage.getItem(LEGACY_APP_SIDEBAR_WIDTH_STORAGE_KEY)
        if (storedValue !== null) window.localStorage.setItem(APP_SIDEBAR_WIDTH_STORAGE_KEY, storedValue)
      }
      window.localStorage.removeItem(LEGACY_APP_SIDEBAR_WIDTH_STORAGE_KEY)
    } catch {
      // ignore localStorage migration errors
    }
    const storedWidth = Number(storedValue)
    if (storedValue === null || !Number.isFinite(storedWidth)) return
    const clampedWidth = clampAppSidebarWidth(storedWidth)
    const nextWidth = clampedWidth <= APP_SIDEBAR_COLLAPSE_WIDTH ? APP_SIDEBAR_MIN_WIDTH : clampedWidth
    sidebarWidthRef.current = nextWidth
    if (nextWidth > APP_SIDEBAR_COLLAPSE_WIDTH) lastExpandedSidebarWidthRef.current = nextWidth
    setSidebarWidth(nextWidth)
  }, [])

  function beginSidebarResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const pointerId = event.pointerId
    const startX = event.clientX
    const startWidth = effectiveSidebarWidth
    setSidebarResizing(true)
    handle.setPointerCapture?.(pointerId)

    function handlePointerMove(moveEvent: PointerEvent) {
      if (moveEvent.pointerId !== pointerId) return
      const requestedWidth = startWidth + moveEvent.clientX - startX
      const clampedWidth = clampAppSidebarWidth(requestedWidth)
      const nextWidth = clampedWidth <= APP_SIDEBAR_COLLAPSE_WIDTH ? APP_SIDEBAR_MIN_WIDTH : clampedWidth
      sidebarWidthRef.current = nextWidth
      setSidebarWidth(nextWidth)
    }

    function finishResize() {
      const settledWidth = sidebarWidthRef.current <= APP_SIDEBAR_COLLAPSE_WIDTH ? APP_SIDEBAR_MIN_WIDTH : sidebarWidthRef.current
      sidebarWidthRef.current = settledWidth
      setSidebarWidth(settledWidth)
      if (settledWidth > APP_SIDEBAR_COLLAPSE_WIDTH) lastExpandedSidebarWidthRef.current = settledWidth
      setSidebarResizing(false)
      try {
        handle.releasePointerCapture?.(pointerId)
      } catch {
        // ignore pointer capture release errors
      }
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerCancel)
      try {
        window.localStorage.setItem(APP_SIDEBAR_WIDTH_STORAGE_KEY, String(settledWidth))
        if (settledWidth > APP_SIDEBAR_COLLAPSE_WIDTH) window.localStorage.setItem(APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY, String(settledWidth))
      } catch {
        // ignore localStorage write errors
      }
    }

    function handlePointerUp(event: PointerEvent) {
      if (event.pointerId === pointerId) finishResize()
    }

    function handlePointerCancel(event: PointerEvent) {
      if (event.pointerId === pointerId) finishResize()
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerCancel)
  }

  function expandAppSidebar() {
    const nextWidth = lastExpandedSidebarWidthRef.current > APP_SIDEBAR_COLLAPSE_WIDTH ? lastExpandedSidebarWidthRef.current : APP_SIDEBAR_DEFAULT_WIDTH
    sidebarWidthRef.current = nextWidth
    setSidebarWidth(nextWidth)
    try {
      window.localStorage.setItem(APP_SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth))
      window.localStorage.setItem(APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY, String(nextWidth))
    } catch {}
  }

  function toggleAppSidebar() {
    const nextWidth = sidebarCollapsed ? APP_SIDEBAR_DEFAULT_WIDTH : APP_SIDEBAR_MIN_WIDTH
    sidebarWidthRef.current = nextWidth
    setSidebarWidth(nextWidth)
    if (nextWidth > APP_SIDEBAR_COLLAPSE_WIDTH) lastExpandedSidebarWidthRef.current = nextWidth
    try {
      window.localStorage.setItem(APP_SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth))
      if (nextWidth > APP_SIDEBAR_COLLAPSE_WIDTH) window.localStorage.setItem(APP_SIDEBAR_LAST_EXPANDED_WIDTH_STORAGE_KEY, String(nextWidth))
    } catch {}
  }

  const {
    sidebarWidth: effectiveSidebarWidth,
    toolsMode,
    mainMode,
  } = appsLayout({
    shellWidth: shellSize.width,
    requestedSidebarWidth: sidebarWidth,
    toolsOpen: workspaceActive && toolsOpen,
    mainMinWidth: mainAreaMinWidth(mainArea.root),
    minimumAppsWidth: workspaceActive ? undefined : 0,
  })
  // Whether the tools area itself is on screen: docked and open, or as the open overlay.
  const toolsShown = workspaceActive && toolsOpen && (toolsMode === 'docked' || toolsOverlayOpen)
  const toolsActiveTab = focusedPane(toolsArea).tabs.find((tab) => tab.id === focusedPane(toolsArea).activeTabId)
  const terminalShown = toolsShown && toolsActiveTab?.kind === 'terminal'
  const sidebarCollapsed = effectiveSidebarWidth <= APP_SIDEBAR_COLLAPSE_WIDTH
  const detail = selection.selectedProjectSessionsQuery.data
  // Derive loaded projects live so renames / worktree changes reach the header immediately; detail
  // remains the selected-project context when that project is outside the normal project pages.
  const selectedProject = selection.projectList.find((project) => project.id === selectedProjectId) ?? detail?.project
  const selectedSession =
    detail?.sessions.find((session) => session.id === selectedSessionId) ??
    detail?.selectedSessionDetail ??
    selectedSessionFromRailCache(queryClient, selectedProjectId, selectedSessionId) ??
    sessionPins.data?.pins.find((pin) => pin.project.id === selectedProjectId && pin.session.id === selectedSessionId)?.session
  useEffect(() => {
    if (selectedSession) knownSessionsRef.current.set(machineSessionKey(machineId, selectedSession.id), selectedSession)
    if (selectedProject) knownProjectsRef.current.set(machineProjectKey(machineId, selectedProject.id), selectedProject)
  }, [machineId, selectedProject, selectedSession])
  const workspaceTitle = selectedProject?.name ?? (selection.selectedProjectSessionsQuery.isLoading ? 'Loading project…' : selectedProjectId ? 'Project' : '')
  const selectedSessionAvailable = Boolean(selectedSession)
  const pageTitle = activeAppNav === 'chat' ? (selectedSession?.title ?? selectedProject?.name) : APP_NAV_ITEMS.find((item) => item.key === activeAppNav)?.label
  const pageTitleLoading = activeAppNav === 'chat' && ((selectedSessionId && !selectedSession) || (selectedProjectId && !selectedProject))
  function backgroundPaneSession(paneMachineId: string, projectId: string | null, sessionId: string): SessionSummary | undefined {
    // The rail cache and pins are the shell's machine's.
    const own = paneMachineId === machineId
    return (
      (own ? selectedSessionFromRailCache(queryClient, projectId, sessionId) : undefined) ??
      backgroundPaneInfo.get(machineSessionKey(paneMachineId, sessionId))?.session ??
      (own ? sessionPins.data?.pins.find((pin) => pin.session.id === sessionId)?.session : undefined) ??
      knownSessionsRef.current.get(machineSessionKey(paneMachineId, sessionId))
    )
  }
  // The favicon shows the most urgent of every open pane, not just the focused one.
  const selectedTabStatus = mostUrgentTabStatus([
    selectedSession?.occupiedStatus,
    ...backgroundPaneSessions.map(({ machineId: paneMachineId, projectId, sessionId }) => backgroundPaneSession(paneMachineId, projectId, sessionId)?.occupiedStatus),
  ])
  useEffect(() => {
    // Keep the previous tab title while the selection is still resolving.
    if (pageTitleLoading) return
    host.setTitle(pageTitle ? `${pageTitle} · Cotta` : 'Cotta')
  }, [host, pageTitle, pageTitleLoading])
  useEffect(() => {
    host.setStatusIcon(selectedTabStatus)
  }, [host, selectedTabStatus])
  // When the focused session becomes available a new selection intent begins, superseding in-flight selection
  // resolutions and clearing the just-created guard. (The runtime itself is ensured by the session pane.)
  useEffect(() => {
    if (!selectedProjectId || !selectedSessionId || !selectedSessionAvailable) return
    beginSelectionIntent()
  }, [selectedProjectId, selectedSessionAvailable, selectedSessionId, beginSelectionIntent])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the panel remounts when the tools dock again (toolsMode) and needs syncing
  useEffect(() => {
    let frame = 0
    let attempts = 0
    function sync() {
      const panel = toolsPanelRef.current
      if (!panel) return
      try {
        if (toolsOpen && panel.isCollapsed()) panel.expand()
        if (!toolsOpen && !panel.isCollapsed()) panel.collapse()
      } catch {
        // A panel that just mounted (docking again after the icon bar) is registered with its group a frame later.
        if (++attempts < 10) frame = requestAnimationFrame(sync)
      }
    }
    sync()
    return () => cancelAnimationFrame(frame)
  }, [toolsOpen, toolsPanelRef, toolsMode])
  // The overlay belongs to the icon bar; docking again (or closing the tools) dismisses it.
  useEffect(() => {
    if (toolsMode === 'docked' || !toolsOpen) setToolsOverlayOpen(false)
  }, [toolsMode, toolsOpen])
  // The overlay closes on Escape inside it and on a press in the main area.
  useEffect(() => {
    if (!toolsOverlayOpen) return
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Element | null
      if (target?.closest('.apps-main-panel')) setToolsOverlayOpen(false)
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && toolsOverlayRef.current?.contains(event.target as Node)) setToolsOverlayOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [toolsOverlayOpen])
  const reconcileSelection = useCallback(
    (selectionSnapshot: { intentId: number; projectId: string | null; sessionId: string | null }, outcomes: Map<string, ProjectRefreshResult>) => {
      if (pendingSessionRequestRef.current !== selectionSnapshot.intentId || selectedProjectId !== selectionSnapshot.projectId || selectedSessionId !== selectionSnapshot.sessionId) return
      if (!selectionSnapshot.projectId) return
      const selectedProjectOutcome = outcomes.get(selectionSnapshot.projectId)
      if (selectedProjectOutcome?.outcome === 'missing') {
        const projects = queryClient.getQueryData<{ pages: Array<{ projects: Array<{ id: string }> }> }>(sessionQueryKeys.projects)
        const nextProjectId = projects?.pages.flatMap((page) => page.projects).find((project) => project.id !== selectionSnapshot.projectId)?.id
        if (nextProjectId) selectProject(nextProjectId)
        else clearSelection()
        return
      }
      if (selectionSnapshot.sessionId) {
        if (selectedSessionFromRailCache(queryClient, selectionSnapshot.projectId, selectionSnapshot.sessionId)) pendingCreatedSelectionRef.current = null
        if (shouldClearMissingSelection({ projectId: selectionSnapshot.projectId, sessionId: selectionSnapshot.sessionId }, selectedProjectOutcome, pendingCreatedSelectionRef.current)) {
          beginSelectionIntent()
          setSelectedSessionId(null)
        }
      }
    },
    [clearSelection, queryClient, selectProject, selectedProjectId, selectedSessionId, setSelectedSessionId, beginSelectionIntent],
  )

  const refreshVisibleWindows = useCallback(
    async (projectIds = visibleProjectIds, sessionIdOverride?: string | null, selectedSessionProjectIds: string[] = []) => {
      const targetProjectIds = [...new Set([...projectIds, selectedProjectId, ...selectedSessionProjectIds].filter((projectId): projectId is string => Boolean(projectId)))]
      if (targetProjectIds.length === 0) return new Map<string, ProjectRefreshResult>()
      const selectionSnapshot = {
        intentId: pendingSessionRequestRef.current,
        projectId: selectedProjectId,
        sessionId: sessionIdOverride ?? selectedSessionId,
      }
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
      try {
        const outcomes = await refreshVisibleProjectSessions(queryClient, api, {
          selectedProjectId: selectionSnapshot.projectId,
          selectedSessionId: selectionSnapshot.sessionId,
          selectedSessionProjectIds,
          visibleProjectIds: targetProjectIds,
        })
        const selectionStillCurrent =
          pendingSessionRequestRef.current === selectionSnapshot.intentId && selectedProjectId === selectionSnapshot.projectId && selectedSessionId === selectionSnapshot.sessionId
        const relocatedSession =
          selectionStillCurrent && selectionSnapshot.projectId && selectionSnapshot.sessionId ? relocatedSelectedSession(outcomes, selectionSnapshot.projectId, selectionSnapshot.sessionId) : null
        if (relocatedSession) {
          beginSelectionIntent()
          selectSessionOwner(relocatedSession.projectId, relocatedSession.id)
        } else {
          reconcileSelection(selectionSnapshot, outcomes)
        }
        setVisibleSessionStates((current) => {
          const next = { ...current }
          for (const projectId of targetProjectIds) {
            if (next[projectId]?.generation !== generations[projectId]) continue
            next[projectId] = { generation: generations[projectId], loading: false, error: false }
          }
          return next
        })
        return outcomes
      } catch (error) {
        console.error('visible-sessions:refresh failed', error)
        setVisibleSessionStates((current) => {
          const next = { ...current }
          for (const projectId of targetProjectIds) {
            if (next[projectId]?.generation !== generations[projectId]) continue
            next[projectId] = { generation: generations[projectId], loading: false, error: true }
          }
          return next
        })
        return new Map<string, ProjectRefreshResult>()
      }
    },
    [queryClient, reconcileSelection, selectSessionOwner, selectedProjectId, selectedSessionId, visibleProjectIds, beginSelectionIntent, api],
  )

  const refreshProjectsOnly = useCallback(async () => {
    const attempted = listVersionStateRef.current
    const outcome = await refreshProjectsWindow(queryClient, api)
    acknowledgeListRefresh(listVersionStateRef.current, attempted, { projects: outcome })
    return outcome
  }, [queryClient, api])

  function handleSelectSession(projectId: string, sessionId: string) {
    beginSelectionIntent()
    setSearchNavigation(null)
    if (projectId !== selectedProjectId || sessionId !== selectedSessionId) {
      selection.selectSession(projectId, sessionId)
    }
    showChat()
  }

  function openSessionTurn(projectId: string, location: SessionLocation) {
    if (projectId !== selectedProjectId || location.sessionId !== selectedSessionId) {
      setSelectedRailContext(null)
      selectSessionOwner(projectId, location.sessionId)
      revealRailSession(projectId, location.sessionId)
    }
    const queryNonce = searchQueryNonceRef.current + 1
    searchQueryNonceRef.current = queryNonce
    setSearchNavigation(
      location.turnId ? { sessionId: location.sessionId, anchorTurnId: location.turnId, target: { kind: 'message', turnId: location.turnId, messageUuid: location.turnId, queryNonce } } : null,
    )
  }

  function handleOpenSharedTurn(sessionId: string, turnId: string) {
    showChat()
    void openSessionLocation({ sessionId, turnId })
  }

  applyLocationSessionRef.current = async (location) => {
    if (!location) {
      // Back/forward to `/` restores the Project recorded on that entry: none is home, otherwise a pending new session.
      const projectId = historyProjectId(navigation.location().state)
      if (currentChatPath === '/' && projectId === selectedProjectId) return
      beginSelectionIntent()
      setSelectedRailContext(null)
      setSearchNavigation(null)
      if (projectId) selectProject(projectId)
      else clearSelection()
      return
    }
    if (chatPath(location) !== currentChatPath) await openSessionLocation(location)
  }

  // The session's current Project is resolved by the server (a share or URL may predate a relocation).
  async function openSessionLocation(location: SessionLocation) {
    const intentId = beginSelectionIntent()
    if (location.sessionId === selectedSessionId && selectedProjectId) {
      openSessionTurn(selectedProjectId, location)
      return
    }
    urlResolvingIntentRef.current = intentId
    try {
      const resolved = await api.fetchSessionProject(location.sessionId)
      if (pendingSessionRequestRef.current !== intentId) return
      if (!resolved) {
        setToast({ message: 'Session is no longer available.', tone: 'error' })
        return
      }
      openSessionTurn(resolved.projectId, location)
    } catch (error) {
      if (pendingSessionRequestRef.current === intentId) setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' })
    } finally {
      // Unresolved or superseded: the next render's URL sync replaces the URL with the current selection.
      if (urlResolvingIntentRef.current === intentId) urlResolvingIntentRef.current = null
      setUrlResolvedTick((tick) => tick + 1)
    }
  }

  async function resolveSearchSelection(searchSelection: SearchSelection) {
    const intentId = beginSelectionIntent()
    const sessionId = searchSelection.result.session.id
    let detail: ProjectSessionSearchResult['session'] | undefined
    try {
      const detailResponse = await api.queryProjectSessions([{ projectId: searchSelection.result.project.id, limit: 1, selectedSessionId: sessionId }])
      if (pendingSessionRequestRef.current !== intentId) return
      const selectedWindow = Object.values(detailResponse.sessionsByProject).find((window) => window.selectedSessionDetail?.id === sessionId)
      detail = selectedWindow?.selectedSessionDetail ?? undefined
      if (!detail) {
        await resetSessionSearchCache(queryClient)
        if (pendingSessionRequestRef.current !== intentId) return
        setToast({ message: 'Session is no longer available.', tone: 'error' })
        return
      }
      setSelectedRailContext({ project: selectedWindow?.project ?? searchSelection.result.project, session: selectedWindow?.selectedSessionDetail ?? searchSelection.result.session })
      if (searchSelection.kind === 'metadata') {
        setSearchNavigation(null)
        selectSessionOwner(detail.projectId, sessionId)
        revealRailSession(detail.projectId, sessionId)
        showChat()
        closeSearch(false)
        return
      }
      const { locator } = searchSelection.match
      if (!locator) return
      const page = await api.fetchSessionTimeline(sessionId, { anchorTurnId: locator.turnId })
      if (pendingSessionRequestRef.current !== intentId) return
      queryClient.setQueryData(sessionQueryKeys.sessionTimeline(sessionId, locator.turnId), page)
      const turn = page.turns.find((item) => item.primaryUserUuid === locator.turnId)
      const targetExists =
        turn?.messages.some((message) => {
          if (typeof message !== 'object' || message === null || !('uuid' in message) || (message as { uuid?: unknown }).uuid !== locator.messageUuid) return false
          const payload = 'message' in message && typeof message.message === 'object' && message.message !== null ? (message.message as { content?: unknown }).content : undefined
          if (typeof payload === 'string') return locator.blockIndex === 0
          const block = Array.isArray(payload) ? payload[locator.blockIndex] : undefined
          return typeof block === 'object' && block !== null && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
        }) ?? false
      selectSessionOwner(detail.projectId, sessionId)
      revealRailSession(detail.projectId, sessionId)
      const queryNonce = searchQueryNonceRef.current + 1
      searchQueryNonceRef.current = queryNonce
      setSearchNavigation({
        sessionId,
        anchorTurnId: targetExists ? locator.turnId : null,
        target: targetExists ? { kind: 'message', turnId: locator.turnId, messageUuid: locator.messageUuid, blockIndex: locator.blockIndex, queryNonce } : { kind: 'jump-latest', queryNonce },
      })
      if (!targetExists) setToast({ message: 'Original message can no longer be located. Opened the session instead.', tone: 'error' })
      showChat()
      closeSearch(false)
    } catch (error) {
      if (pendingSessionRequestRef.current !== intentId) return
      if (error instanceof TimelineSnapshotStaleError && detail) {
        selectSessionOwner(detail.projectId, sessionId)
        revealRailSession(detail.projectId, sessionId)
        const queryNonce = searchQueryNonceRef.current + 1
        searchQueryNonceRef.current = queryNonce
        setSearchNavigation({ sessionId, anchorTurnId: null, target: { kind: 'jump-latest', queryNonce } })
        setToast({ message: 'Original message can no longer be located. Opened the session instead.', tone: 'error' })
        showChat()
        closeSearch(false)
        return
      }
      setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' })
    }
  }

  async function handlePinSession(sessionId: string, pinned: boolean) {
    try {
      await api.setSessionPinned(sessionId, pinned)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to ${pinned ? 'pin' : 'unpin'} session: ${message}`, tone: 'error' })
      throw error
    }
    setToast({ message: pinned ? 'Session pinned' : 'Session unpinned', tone: 'success' })
    void sessionPins.refetch()
  }

  async function handleRestartSession(sessionId: string) {
    const intentId = beginSelectionIntent()
    const projectId = selectedProjectId
    try {
      const result = await api.restartSessionRuntime(sessionId)
      if (pendingSessionRequestRef.current !== intentId || selectedSessionId !== sessionId) return
      const key = machineSessionKey(machineId, sessionId)
      setRestartNonces((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }))
      await refreshVisibleWindows(projectId ? [projectId] : [])
      if (pendingSessionRequestRef.current !== intentId || selectedSessionId !== sessionId) return
      setToast({ message: result.restarted ? 'Runtime restarted' : 'Runtime closed for CLI', tone: 'success' })
    } catch (error) {
      if (pendingSessionRequestRef.current !== intentId) throw error
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to restart runtime: ${message}`, tone: 'error' })
      throw error
    }
  }

  async function handleDeleteSession(projectId: string, sessionId: string, confirmationSessionId: string) {
    try {
      await api.deleteSession(projectId, sessionId, confirmationSessionId)
      removeProjectSessionFromCache(queryClient, projectId, sessionId)
      await resetSessionSearchCache(queryClient)
      if (selectedSessionId === sessionId) {
        beginSelectionIntent()
        setSelectedSessionId(null)
      }
      await refreshProjectsOnly()
      await refreshVisibleWindows([projectId])
      await sessionPins.refetch()
      setToast({ message: 'Session deleted', tone: 'success' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to delete session: ${message}`, tone: 'error' })
      throw error
    }
  }

  async function handleRenameSession(projectId: string, sessionId: string, title: string) {
    try {
      await api.renameSession(projectId, sessionId, title)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setToast({ message: `Failed to rename session: ${message}`, tone: 'error' })
      throw error
    }
    try {
      const outcomes = await refreshVisibleWindows([projectId])
      const pins = await sessionPins.refetch()
      const refreshed = outcomes.get(projectId)
      if (!refreshed || refreshed.outcome === 'missing' || pins.isError) {
        setToast({ message: 'Session renamed, but lists could not be refreshed.', tone: 'error' })
        return
      }
      setToast({ message: 'Session renamed', tone: 'success' })
    } catch (error) {
      console.error('session:rename refresh failed', error)
      setToast({ message: 'Session renamed, but lists could not be refreshed.', tone: 'error' })
    }
  }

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
        applySessionSignals(machineId, plan.sessionSignals)
        for (const { sessionId, invalidateSubagents } of plan.sessionSignals) {
          if (invalidateSubagents) void queryClient.invalidateQueries({ queryKey: ['turn-subagents-tree', sessionId] })
        }
        // Panes outside the focus refresh their own summaries when their project or session changes.
        refreshBackgroundPanes(
          machineId,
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
  }, [
    machineId,
    queryClient,
    applySessionSignals,
    refreshBackgroundPanes,
    refreshProjectsOnly,
    refreshVisibleWindows,
    selectedProjectId,
    selectedSessionId,
    visibleProjectIds,
    sessionPins.refetch,
    api.connectListVersions,
    openSessionsKey,
  ])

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
      await api.refreshProjects(selection.selectedProjectId)
      await refreshProjectsOnly()
      await sessionPins.refetch()
      const sessions = await refreshVisibleWindows()
      acknowledgeListRefresh(listVersionStateRef.current, attempted, { sessions })
    } finally {
      setRefreshingLists(false)
    }
  }

  function handleOpenAccount() {
    navigation.push(`${appNavPath('settings')}#settings-account-heading`)
    setActiveAppNav('settings')
    requestAnimationFrame(() => document.getElementById('settings-account-heading')?.scrollIntoView({ block: 'start' }))
  }

  /** Makes `pane` the focused pane and points the shell's selection at its session. */
  function focusMainPane(pane: PaneNode) {
    const tab = activeTab(pane)
    // The focused pane shows the shell's selection, which is on the shell's machine; until the selection names its
    // machine, a pane of another machine stays unfocused (it still works: Timeline, Composer, approvals).
    if (tab.kind === 'session' && tab.machineId !== machineId) return
    setMainArea((area) => focusPane(area, pane.id))
    if (tab.kind !== 'session') return
    if (tab.projectId && tab.sessionId) handleSelectSession(tab.projectId, tab.sessionId)
    else if (tab.projectId) startPendingProject(tab.projectId)
    else beginNewConversation()
  }

  function closeMainPane(paneId: string) {
    let next = closePane(mainArea, paneId)
    if (!next) return
    // Focus moves to a pane of the shell's machine when there is one (see focusMainPane).
    const ownPane = panes(next.root).find((candidate) => {
      const tab = activeTab(candidate)
      return tab.kind !== 'session' || tab.machineId === machineId
    })
    if (ownPane && (activeTab(focusedPane(next)) as SessionTab).machineId !== machineId) next = focusPane(next, ownPane.id)
    setMainArea(next)
    if (next.focusedPaneId !== mainArea.focusedPaneId) {
      const tab = activeTab(focusedPane(next))
      if (tab.kind === 'session' && tab.machineId !== machineId) beginNewConversation()
      else focusMainPane(focusedPane(next))
    }
  }

  /** Opens a rail session in a new pane beside `targetPaneId` (the focused pane by default), or focuses it if already open. */
  function openSessionInSplit(session: DraggedSession, targetPaneId = mainArea.focusedPaneId, side: SplitSide = 'right') {
    const existing = paneForSession(mainArea, machineId, session.sessionId)
    if (existing) {
      focusMainPane(existing)
      return
    }
    const next = splitPane(mainArea, targetPaneId, side, sessionTab(machineId, session.projectId, session.sessionId))
    if (!next) return
    setMainArea(next)
    handleSelectSession(session.projectId, session.sessionId)
  }

  function dropSessionOnPane(paneId: string, zone: DropZone, session: DraggedSession) {
    if (zone !== 'center') {
      openSessionInSplit(session, paneId, zone)
      return
    }
    const existing = paneForSession(mainArea, machineId, session.sessionId)
    if (existing) {
      focusMainPane(existing)
      return
    }
    setMainArea((area) => focusPane(area, paneId))
    handleSelectSession(session.projectId, session.sessionId)
  }

  /** One main-area pane. The focused pane shows the shell's selection; the others show the session their tab holds. */
  /** What a main pane shows: the shell's selection when focused, otherwise its own tab's session. */
  function mainPaneIdentity(pane: PaneNode, focused: boolean) {
    const tab = activeTab(pane) as SessionTab
    const paneMachineId = focused ? machineId : tab.machineId
    const projectId = focused ? selectedProjectId : tab.projectId
    const sessionId = focused ? selectedSessionId : tab.sessionId
    const project = focused
      ? selectedProject
      : projectId
        ? ((paneMachineId === machineId ? selection.projectList.find((candidate) => candidate.id === projectId) : undefined) ??
          (sessionId ? backgroundPaneInfo.get(machineSessionKey(paneMachineId, sessionId))?.project : undefined) ??
          knownProjectsRef.current.get(machineProjectKey(paneMachineId, projectId)) ??
          undefined)
        : undefined
    const session = focused ? selectedSession : sessionId ? backgroundPaneSession(paneMachineId, projectId, sessionId) : undefined
    const title = focused ? workspaceTitle : (project?.name ?? (projectId ? 'Project' : ''))
    return { machineId: paneMachineId, projectId, sessionId, project, session, title }
  }

  function renderMainPane(pane: PaneNode, focused: boolean) {
    const paneIndex = mainPanes.findIndex((candidate) => candidate.id === pane.id)
    // With tabs (narrow screens) only the focused pane shows, so it carries both edge controls.
    const isFirst = mainMode === 'tabs' ? focused : paneIndex <= 0
    const isLast = mainMode === 'tabs' ? focused : paneIndex === mainPanes.length - 1
    const canClose = mainPanes.length > 1
    const { machineId: paneMachineId, projectId: paneProjectId, sessionId: paneSessionId, project: paneProject, session: paneSession, title: paneTitle } = mainPaneIdentity(pane, focused)
    const paneScope = machineScopes.get(paneMachineId)
    const paneKey = paneSessionId ? machineSessionKey(paneMachineId, paneSessionId) : null
    const ownMachine = paneMachineId === machineId
    return (
      <PaneDropTarget allowSides={mainMode === 'split' && mainPanes.length < AREA_MAX_PANES.main} onDropSession={(zone, dragged) => dropSessionOnPane(pane.id, zone, dragged)}>
        <section
          className="workspace-panel"
          data-focused={focused ? 'true' : 'false'}
          data-waiting={paneSession?.occupiedStatus === 'waiting' ? 'true' : undefined}
          onPointerDownCapture={() => {
            if (!focused) focusMainPane(pane)
          }}
        >
          <div className="workspace-main-pane">
            <div className="workspace-main-content">
              {focused && selection.selectedProjectSessionsQuery.isError ? (
                <div className="panel error workspace-panel-error">
                  Failed to load project sessions: {selection.selectedProjectSessionsQuery.error instanceof Error ? selection.selectedProjectSessionsQuery.error.message : 'unknown error'}
                </div>
              ) : !paneScope ? (
                <div className="panel workspace-panel-error">
                  This pane's machine is not connected.{' '}
                  {canClose ? (
                    <button type="button" onClick={() => closeMainPane(pane.id)}>
                      Close pane
                    </button>
                  ) : null}
                </div>
              ) : (
                <MachineScopeProvider scope={paneScope}>
                  <MachineSessionPane
                    chatHeader={
                      <header className="workspace-main-header workspace-panel-header">
                        <div className="project-title-block">
                          {isFirst ? (
                            <button
                              className="workspace-pane-toggle workspace-sidebar-toggle"
                              type="button"
                              onClick={toggleAppSidebar}
                              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                              aria-expanded={!sidebarCollapsed}
                              aria-controls="app-sidebar"
                              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                            >
                              <WorkspacePaneToggleIcon expanded={!sidebarCollapsed} />
                            </button>
                          ) : null}
                          <div className="project-title-text">
                            <div
                              className="project-session-title"
                              title={paneSession ? `${paneTitle} / ${paneSession.title}` : paneTitle || undefined}
                              data-has-project={paneProjectId ? 'true' : 'false'}
                              data-has-session={paneSession ? 'true' : 'false'}
                              data-has-worktree={paneProject?.worktreeName ? 'true' : 'false'}
                            >
                              {paneProjectId ? (
                                <svg viewBox="0 0 640 640" className="project-card-folder-icon" aria-hidden="true" data-icon="FolderOutlined">
                                  <path
                                    d="M129.5 464 179.5 304h379.4l-50 160H129.5zM320.2 512H509c21 0 39.6-13.6 45.8-33.7l50-160c9.7-30.9-13.3-62.3-45.9-62.3H179.6c-21 0-39.6 13.6-45.8 33.7L112.2 358.4V160c0-8.8 7.2-16 16-16h138.7c3.5 0 6.8 1.1 9.6 3.2l38.4 28.8c13.8 10.4 30.7 16 48 16h117.3c8.8 0 16 7.2 16 16h48c0-35.3-28.7-64-64-64H362.9c-6.9 0-13.7-2.2-19.2-6.4l-38.4-28.8C294.2 100.5 280.8 96 266.9 96H128.2c-35.3 0-64 28.7-64 64v288c0 35.3 28.7 64 64 64h192z"
                                    fill="currentColor"
                                  />
                                </svg>
                              ) : null}
                              <span className="project-name">{paneTitle}</span>
                              {paneProject?.worktreeName ? <WorktreeBadge name={paneProject.worktreeName} /> : null}
                              {paneSession ? (
                                <span className="project-session-identity">
                                  <span className="project-session-separator" aria-hidden="true">
                                    /
                                  </span>
                                  <span className="project-session-name">{paneSession.title}</span>
                                </span>
                              ) : null}
                            </div>
                          </div>
                        </div>
                        <div className="project-meta-lines">
                          {canClose ? (
                            <button type="button" className="workspace-pane-toggle workspace-pane-close" onClick={() => closeMainPane(pane.id)} aria-label="Close pane" title="Close pane">
                              ×
                            </button>
                          ) : null}
                          {isLast ? (
                            <button
                              className="workspace-pane-toggle workspace-explorer-toggle"
                              type="button"
                              onClick={toggleTools}
                              aria-label={toolsShown ? 'Collapse tools' : 'Expand tools'}
                              aria-expanded={toolsShown}
                              aria-controls="workbench-tools"
                              title={toolsShown ? 'Collapse tools' : 'Expand tools'}
                            >
                              <WorkspacePaneToggleIcon expanded={toolsShown} />
                            </button>
                          ) : null}
                        </div>
                      </header>
                    }
                    projectId={paneProjectId}
                    projectName={paneProject?.name}
                    projectPath={paneProject?.path ?? null}
                    transcriptSignal={paneKey ? (transcriptSignals[paneKey] ?? null) : null}
                    timelineControlSignal={paneKey ? (timelineControlSignals[paneKey] ?? null) : null}
                    restartNonce={paneKey ? (restartNonces[paneKey] ?? 0) : 0}
                    selectedSession={paneSession}
                    selectedSessionId={paneSessionId}
                    setSelectedSessionId={focused ? selection.setSelectedSessionId : () => {}}
                    searchAnchorTurnId={focused && searchNavigation?.sessionId === paneSessionId ? searchNavigation.anchorTurnId : null}
                    searchTarget={focused && searchNavigation?.sessionId === paneSessionId ? searchNavigation.target : null}
                    onSearchTargetHandled={() => setSearchNavigation((current) => (current ? { ...current, target: null } : current))}
                    onJumpToLatest={() => {
                      // This pane's session: the press that triggered it may have just moved focus here.
                      if (!paneSessionId) return
                      const queryNonce = searchQueryNonceRef.current + 1
                      searchQueryNonceRef.current = queryNonce
                      setSearchNavigation({ sessionId: paneSessionId, anchorTurnId: null, target: { kind: 'jump-latest', queryNonce } })
                    }}
                    refreshSessionLists={ownMachine ? refreshVisibleWindows : (projectIds) => refreshBackgroundPanes(paneMachineId, projectIds)}
                    onSessionCreated={(createdProjectId, createdSessionId) => handlePaneSessionCreated(pane.id, createdProjectId, createdSessionId)}
                    onForkSession={(forkProjectId, forkSessionId, upToMessageId) => handlePaneFork(paneMachineId, forkProjectId, forkSessionId, upToMessageId)}
                    onNotify={setToast}
                  />
                </MachineScopeProvider>
              )}
            </div>
          </div>
        </section>
      </PaneDropTarget>
    )
  }

  const railPanes: RailPanes = {
    openSessionIds: new Set(openSessions.map(({ sessionId }) => sessionId)),
    split: mainPanes.length > 1,
    canOpenInSplit: mainPanes.length < AREA_MAX_PANES.main,
    openInSplit: (session) => openSessionInSplit(session),
  }
  const projectsContent = selection.projectsQuery.isLoading ? (
    <ProjectListSkeleton />
  ) : selection.projectsQuery.isError ? (
    <div className="rail-empty error-text">Failed to load projects: {selection.projectsQuery.error instanceof Error ? selection.projectsQuery.error.message : 'unknown error'}</div>
  ) : (
    <ProjectSessionRail
      projects={selection.projectList}
      pins={sessionPins.data?.pins}
      selectedProjectId={selectedProjectId}
      selectedSessionId={selectedSessionId}
      selectedProjectContext={selectedRailContext?.project.id === selectedProjectId ? selectedRailContext.project : selectedProject}
      selectedSessionSummary={selectedRailContext?.session.id === selectedSessionId ? selectedRailContext.session : selectedSession}
      highlightedSession={highlightedRailSession}
      projectsHasMore={selection.projectsQuery.hasNextPage}
      projectsLoadingMore={selection.projectsQuery.isFetchingNextPage}
      refreshingProjects={refreshingLists}
      listUpdatesReconnecting={listUpdatesReconnecting}
      onLoadMoreProjects={() => {
        if (projectLoadMoreInFlightRef.current || !selection.projectsQuery.hasNextPage || selection.projectsQuery.isFetchingNextPage) return
        projectLoadMoreInFlightRef.current = true
        void selection.projectsQuery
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
      onSelectProject={(projectId) => {
        beginSelectionIntent()
        pushNextUrlRef.current = true
        setSelectedRailContext(null)
        selection.selectProject(projectId)
      }}
      onSelectSession={(projectId, sessionId) => {
        if (selectedRailContext?.session.id !== sessionId) setSelectedRailContext(null)
        handleSelectSession(projectId, sessionId)
      }}
      onDeleteSession={handleDeleteSession}
      onRenameSession={handleRenameSession}
      onPinSession={handlePinSession}
      onForkSession={handleForkSession}
      onRestartSession={handleRestartSession}
      onSessionCursorStale={(projectId) => {
        void refreshVisibleWindows([projectId])
      }}
      onHighlightedSessionSeen={() => setHighlightedRailSeen(true)}
    />
  )

  return (
    <AppLayout
      layoutRef={appLayoutRef}
      sidebarWidth={effectiveSidebarWidth}
      sidebarCollapsed={effectiveSidebarWidth <= APP_SIDEBAR_COLLAPSE_WIDTH}
      sidebarResizing={sidebarResizing}
      sidebar={
        <AppSidebar
          activeAppNav={activeAppNav}
          terminalOpen={terminalShown}
          terminalConnected={terminalConnected}
          authSession={authSession.data}
          createMenu={
            <button className="app-sidebar-plus" type="button" onClick={beginNewSession} disabled={refreshingLists} aria-label="New Session" title="New Session">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 4v12M4 10h12" />
              </svg>
            </button>
          }
          projectsContent={<RailPanesProvider value={railPanes}>{projectsContent}</RailPanesProvider>}
          onNavigate={navigateAppNav}
          onOpenTerminal={host.terminal ? toggleTerminal : undefined}
          onExpandSidebar={expandAppSidebar}
          onOpenAccount={handleOpenAccount}
          onOpenSearch={() => setSearchOpen(true)}
          onOpenStats={openStats}
          searchTriggerRef={searchTriggerRef}
        />
      }
      onSidebarResizeStart={beginSidebarResize}
    >
      <div className="app-main">
        <section className="apps-view" hidden={!workspaceActive} data-tools-mode={toolsMode}>
          <Group orientation="horizontal" className="apps-split">
            <Panel id="workbench-main" minSize={MAIN_AREA_MIN_WIDTH} className="apps-main-panel">
              <section className="workspace-group" data-main-tabs={mainMode === 'tabs' && mainPanes.length > 1 ? 'true' : undefined}>
                {mainMode === 'tabs' && mainPanes.length > 1 ? (
                  <div className="main-pane-tabs" role="tablist" aria-label="Open sessions">
                    {mainPanes.map((pane) => {
                      const focused = pane.id === mainArea.focusedPaneId
                      const { session, title } = mainPaneIdentity(pane, focused)
                      const status = mostUrgentTabStatus([session?.occupiedStatus])
                      return (
                        <button
                          key={pane.id}
                          type="button"
                          role="tab"
                          className="main-pane-tab"
                          aria-selected={focused}
                          data-status={status ?? undefined}
                          onClick={() => focusMainPane(pane)}
                          title={session?.title ?? title}
                        >
                          {status ? <span className="main-pane-tab-dot" aria-hidden="true" /> : null}
                          <span className="main-pane-tab-label">{session?.title ?? (title || 'New session')}</span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
                <AreaView
                  area={mainArea}
                  mode={mainMode}
                  minPaneSize={MAIN_AREA_MIN_WIDTH}
                  onSplitSizesChange={(splitId, sizes) => setMainArea((current) => setSplitSizes(current, splitId, sizes))}
                  renderPane={(pane, { focused }) => renderMainPane(pane, focused)}
                />
              </section>
            </Panel>
            {toolsMode === 'docked' ? <Separator className="layout-separator apps-tools-separator" disabled={!toolsOpen} /> : null}
            {toolsMode === 'docked' ? (
              <Panel
                id="workbench-tools-panel"
                panelRef={toolsPanelRef}
                collapsible
                collapsedSize={0}
                minSize={TOOLS_AREA_MIN_WIDTH}
                defaultSize="38"
                className="apps-tools-panel"
                onResize={(size, _id, previous) => {
                  // Dragging the separator past the minimum collapses the area; keep the toggle in step with it. The first
                  // report (before the group is measured) is not a collapse.
                  if (size.inPixels === 0 && (previous?.inPixels ?? 0) > 0 && toolsOpen) setToolsOpen(false)
                }}
              >
                <div className="apps-tools-content" id="workbench-tools" hidden={!toolsOpen}>
                  <HostSlot hosts={toolsHosts} id="tools" />
                </div>
              </Panel>
            ) : null}
          </Group>
          {toolsMode === 'rail' && toolsOpen ? (
            <>
              <nav className="tools-rail" aria-label="Tools">
                {panes(toolsArea.root).flatMap((pane) =>
                  pane.tabs.map((tab) => {
                    const pressed = toolsOverlayOpen && toolsArea.focusedPaneId === pane.id && pane.activeTabId === tab.id
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        className="tools-rail-button"
                        aria-label={TOOLS_TAB_LABEL[tab.kind]}
                        title={TOOLS_TAB_LABEL[tab.kind]}
                        aria-pressed={pressed}
                        onClick={() => (pressed ? setToolsOverlayOpen(false) : showToolsTab(pane.id, tab.id))}
                      >
                        <ToolsTabIcon kind={tab.kind} />
                      </button>
                    )
                  }),
                )}
              </nav>
              <div className="apps-tools-content tools-overlay" id="workbench-tools" hidden={!toolsOverlayOpen} ref={toolsOverlayRef}>
                <HostSlot hosts={toolsHosts} id="tools" />
              </div>
            </>
          ) : null}
          <StablePortals
            hosts={toolsHosts}
            items={[
              {
                id: 'tools',
                content: (
                  <ToolsArea
                    area={toolsArea}
                    onAreaChange={(next) => {
                      if (next) setToolsArea(next)
                      else setToolsOpen(false)
                    }}
                    visible={toolsShown}
                    project={{ projectId: selectedProjectId, projectName: selectedProject?.name, currentCwd: selectedSession?.currentCwd ?? selectedProject?.path ?? null }}
                    onTerminalConnectedChange={setTerminalConnected}
                  />
                ),
              },
            ]}
          />
        </section>
        <section className="app-route-view" hidden={workspaceActive}>
          {activeAppNav === 'agents' ? (
            <AgentsPage setStatus={setToast} />
          ) : activeAppNav === 'settings' ? (
            <SettingsPanel settings={settings} authSession={authSession.data} onLogout={handleLogout} />
          ) : activeAppNav === 'shares' ? (
            <ShareManagementPanel onOpenTurn={handleOpenSharedTurn} sharingEnabled={!!settings.publicBaseUrl} />
          ) : (
            <PlaceholderPage title={APP_NAV_ITEMS.find((item) => item.key === activeAppNav)?.label ?? 'Page'} />
          )}
        </section>
      </div>
      <SessionSearchDialog open={searchOpen} onClose={closeSearch} onSelect={resolveSearchSelection} />
      {[...otherMachineSessions].map(([otherMachineId, sessions]) => {
        const scope = machineScopes.get(otherMachineId)
        return scope ? (
          <MachineScopeProvider key={otherMachineId} scope={scope}>
            <MachineSessionSignals
              sessions={sessions}
              onSignals={(signals, changedProjectIds) => {
                applySessionSignals(otherMachineId, signals)
                refreshBackgroundPanes(otherMachineId, changedProjectIds)
              }}
            />
          </MachineScopeProvider>
        ) : null
      })}
      {toast ? (
        <div className={`settings-toast settings-toast-${toast.tone}`} role="status">
          {toast.message}
        </div>
      ) : null}
      {projectChoiceOpen ? (
        <dialog className="project-choice-dialog" open aria-labelledby="project-choice-title">
          <form className="project-choice-form">
            <h2 id="project-choice-title">Choose a project</h2>
            <p>Your first message will start a new session in the selected project.</p>
            {selection.projectList.length > 0 ? (
              <div className="project-choice-list">
                {selection.projectList.map((project) => (
                  <button key={project.id} type="button" onClick={() => startPendingProject(project.id)}>
                    {project.name}
                  </button>
                ))}
              </div>
            ) : (
              <p className="panel muted">No existing projects found.</p>
            )}
            <div className="project-choice-actions">
              <button type="button" onClick={() => setProjectChoiceOpen(false)}>
                Cancel
              </button>
            </div>
          </form>
        </dialog>
      ) : null}
    </AppLayout>
  )
}
