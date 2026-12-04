import {
  type AppSettings,
  appSettingsSchema,
  type ProjectSessionSearchMatch,
  type ProjectSessionSearchResult,
  type ProjectSummary,
  type SessionPin,
  type SessionSummary,
  type TerminalInfo,
} from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Group, Panel, Separator, usePanelRef } from 'react-resizable-panels'
import { TimelineSnapshotStaleError } from './api'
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
import { MachineNode, MachineSection, type MachineSectionHandle, type MachineSectionProps, type MachineSelectionView, type OpenSession, type SelectionIntents } from './app/machine-section'
import { type PaneSessionRef, paneSessionQueryKeys, usePaneSessionInfo } from './app/pane-sessions'
import { WorktreeBadge } from './app/session-history'
import { SessionPane, type SessionPaneProps } from './app/session-pane'
import { resetSessionSearchCache, type SessionSignals, selectedSessionFromRailCache, sessionQueryKeys } from './app/session-query-refresh'
import { SessionSearchDialog } from './app/session-search-dialog'
import { SettingsPage } from './app/settings-page'
import { mostUrgentTabStatus } from './app/tab-status'
import { terminalTitle } from './app/terminal-panel'
import { TOOLS_TAB_LABEL, ToolsArea, ToolsTabIcon } from './app/tools-area'
import type { ToastState } from './app/turn-composer'
import { WorkspacePaneToggleIcon } from './app/workspace-panel'
import { MachineScopeProvider, machineSessionKey, useMachineApi, useMachineDirectory, useMachineScope, useMachineScopes } from './client/machine-scope'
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
  setTerminalId,
  splitPane,
  terminalTabs,
} from './layout/layout-model'
import { readWorkbenchLayout, writeWorkbenchLayout } from './layout/layout-storage'
import { type DraggedSession, type DropZone, PaneDropTarget } from './layout/session-drag'
import { HostSlot, StablePortals, useStableHosts } from './layout/stable-host'
import type { TimelineControlSignal, TranscriptSignal } from './timeline'

const DEFAULT_SETTINGS: AppSettings = appSettingsSchema.parse({})
const NO_OPEN_SESSIONS: OpenSession[] = []

type SectionCallbacks = Pick<MachineSectionProps, 'actions' | 'onSignals' | 'onRestarted' | 'onView' | 'handleRef'>

/** Summaries compare by value: a section may report an equal summary as a new object, and must not loop. */
function sameSummary(left: object | undefined, right: object | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right))
}

function sameSelectionView(left: MachineSelectionView, right: MachineSelectionView): boolean {
  return (
    left.machineId === right.machineId &&
    sameSummary(left.project, right.project) &&
    sameSummary(left.session, right.session) &&
    left.loading === right.loading &&
    left.error === right.error &&
    left.refreshingLists === right.refreshingLists
  )
}

/**
 * A session pane with its own machine's settings (models, defaults) and signed-in user. Mount it inside that machine's
 * scope; for the shell's machine these are the shell's own queries.
 */
function MachineSessionPane(props: Omit<SessionPaneProps, 'settings'>) {
  const api = useMachineApi()
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.fetchSettings, retry: false })
  return <SessionPane {...props} settings={settings.data?.settings ?? DEFAULT_SETTINGS} />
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

/** Machine recorded on a history entry by the URL sync (paths name sessions, not machines); null on older entries. */
function historyMachineId(state: unknown): string | null {
  const machineId = (state as { machineId?: unknown } | null)?.machineId
  return typeof machineId === 'string' ? machineId : null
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
function defaultToolsArea(): Area {
  const files = createArea('tools', { kind: 'files', id: 'files' })
  const withChanges = addTab(files, files.focusedPaneId, { kind: 'changes', id: 'changes' }) ?? files
  return activateTab(withChanges, withChanges.focusedPaneId, 'files')
}

function initialToolsArea(stored: Area | null, withTerminal: boolean, terminalAvailable: boolean, machineId: string): Area {
  const area = (stored && !terminalAvailable ? withoutTerminals(stored) : stored) ?? defaultToolsArea()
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
  // The workbench's own machine: the account, settings and app pages. Every listed machine has a sidebar section, and
  // the selection — and so the focused pane — can be on any of them.
  const { machineId: ownMachineId, api } = useMachineScope()
  const machineScopes = useMachineScopes()
  const directory = useMachineDirectory()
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
  const settings: AppSettings = settingsQuery.data?.settings ?? appSettingsSchema.parse({})
  const catalogMissing = settingsQuery.isSuccess && !settings.modelCatalog
  const authed = Boolean(authSession.data?.authenticated)
  const workspaceActive = activeAppNav === 'chat'
  // The selection names its machine; that machine's section resolves it against its lists and reports the result.
  const [selection, setSelection] = useState<{ machineId: string; projectId: string | null; sessionId: string | null }>(() => ({ machineId: ownMachineId, projectId: null, sessionId: null }))
  const { machineId, projectId: selectedProjectId, sessionId: selectedSessionId } = selection
  const selectSessionOwner = useCallback((onMachineId: string, projectId: string, sessionId: string) => setSelection({ machineId: onMachineId, projectId, sessionId }), [])
  const selectProject = useCallback((onMachineId: string, projectId: string) => setSelection({ machineId: onMachineId, projectId, sessionId: null }), [])
  const clearSelection = useCallback(() => setSelection((current) => ({ machineId: current.machineId, projectId: null, sessionId: null })), [])
  const setSelectedSessionId = useCallback((sessionId: string | null) => setSelection((current) => ({ ...current, sessionId })), [])
  // Each section reports the selection while it is on that machine.
  const [selectionViews, setSelectionViews] = useState<Record<string, MachineSelectionView>>({})
  const selectedView = selectionViews[machineId]
  const selectedScope = machineScopes.get(machineId)
  // A machine that goes away (removed from Desktop) takes the selection back to the workbench's own machine.
  useEffect(() => {
    if (!selectedScope) setSelection({ machineId: ownMachineId, projectId: null, sessionId: null })
  }, [selectedScope, ownMachineId])
  const sectionHandles = useRef(new Map<string, MachineSectionHandle>())
  const [sidebarWidth, setSidebarWidth] = useState(APP_SIDEBAR_DEFAULT_WIDTH)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const [shellSize, setShellSize] = useState({ width: 0, height: 0 })
  // This browser tab's remembered layout, read once; every part that does not validate falls back to its default.
  const [storedLayout] = useState(readWorkbenchLayout)
  // Tools area (Files, Changes, the machine terminal). It collapses rather than unmounts, so its tabs keep their state.
  const [terminalRequested] = useState(() => host.terminal && terminalOpenFromLocation(navigation.location()))
  const [toolsOpen, setToolsOpen] = useState(() => terminalRequested || (storedLayout.toolsOpen ?? false))
  const [toolsArea, setToolsArea] = useState<Area>(() => initialToolsArea(storedLayout.tools, terminalRequested, host.terminal, ownMachineId))
  const toolsPanelRef = usePanelRef()
  // On a narrow screen the open tools area is an icon bar; the area itself shows as an overlay while this is set.
  const [toolsOverlayOpen, setToolsOverlayOpen] = useState(false)
  // The tools area renders once and moves between its docked panel and the overlay without remounting.
  const toolsHosts = useStableHosts()
  const toolsOverlayRef = useRef<HTMLDivElement | null>(null)
  const [projectChoiceOpen, setProjectChoiceOpen] = useState(false)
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
  const [highlightedRailSession, setHighlightedRailSession] = useState<{ machineId: string; projectId: string; sessionId: string } | null>(null)
  const [selectedRailContext, setSelectedRailContext] = useState<{ machineId: string; project: ProjectSessionSearchResult['project']; session: ProjectSessionSearchResult['session'] } | null>(null)
  const [highlightedRailSeen, setHighlightedRailSeen] = useState(false)
  const sidebarWidthRef = useRef(APP_SIDEBAR_DEFAULT_WIDTH)
  const appLayoutRef = useRef<HTMLDivElement | null>(null)
  const lastExpandedSidebarWidthRef = useRef(APP_SIDEBAR_DEFAULT_WIDTH)
  const pendingSessionRequestRef = useRef(0)
  const pendingCreatedSelectionRef = useRef<{ projectId: string; sessionId: string } | null>(null)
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
  // Every pane's session by machine, the focused pane's first: each machine's section watches its own in its list
  // stream and delivers each its signals.
  const openSessionsByMachine = useMemo(() => {
    const focused = mainArea.focusedPaneId
    const byMachine = new Map<string, OpenSession[]>()
    for (const pane of panes(mainArea.root).sort((left, right) => (left.id === focused ? -1 : right.id === focused ? 1 : 0))) {
      for (const tab of pane.tabs) {
        if (tab.kind !== 'session' || !tab.projectId || !tab.sessionId) continue
        byMachine.set(tab.machineId, [...(byMachine.get(tab.machineId) ?? []), { projectId: tab.projectId, sessionId: tab.sessionId }])
      }
    }
    return byMachine
  }, [mainArea])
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
    // Entries record the selection's machine: two machines can hold the same session id.
    const state = currentChatPath === '/' ? { machineId, projectId: selectedProjectId } : { machineId }
    const location = navigation.location()
    if (location.pathname === currentChatPath) {
      const machineChanged = (historyMachineId(location.state) ?? ownMachineId) !== machineId
      if (machineChanged || (currentChatPath === '/' && historyProjectId(location.state) !== selectedProjectId)) navigation.replace(`${location.pathname}${location.search}${location.hash}`, state)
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

  const beginSelectionIntent = useCallback((): number => {
    pendingCreatedSelectionRef.current = null
    const requestId = pendingSessionRequestRef.current + 1
    pendingSessionRequestRef.current = requestId
    return requestId
  }, [])
  const selectionIntents = useMemo<SelectionIntents>(() => ({ current: pendingSessionRequestRef, begin: beginSelectionIntent, pendingCreated: pendingCreatedSelectionRef }), [beginSelectionIntent])
  // Each machine's section gets callbacks that keep their identity, so its refreshes and stream are not rebuilt.
  const sectionCallbackCache = useRef(new Map<string, SectionCallbacks>())
  function sectionCallbacks(onMachineId: string): SectionCallbacks {
    const cached = sectionCallbackCache.current.get(onMachineId)
    if (cached) return cached
    const callbacks: SectionCallbacks = {
      actions: {
        selectSession: (projectId, sessionId) => setSelection({ machineId: onMachineId, projectId, sessionId }),
        selectProject: (projectId) => setSelection({ machineId: onMachineId, projectId, sessionId: null }),
        clearSelection: () => setSelection((current) => (current.machineId === onMachineId ? { ...current, projectId: null, sessionId: null } : current)),
        setSelectedSessionId: (sessionId) => setSelection((current) => (current.machineId === onMachineId ? { ...current, sessionId } : current)),
      },
      onSignals: (signals, changedProjectIds) => {
        applySessionSignals(onMachineId, signals)
        refreshBackgroundPanes(onMachineId, changedProjectIds)
      },
      onRestarted: (sessionId) => {
        const key = machineSessionKey(onMachineId, sessionId)
        setRestartNonces((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }))
      },
      onView: (view) =>
        setSelectionViews((current) => {
          const previous = current[onMachineId]
          if (!view) {
            if (!previous) return current
            const { [onMachineId]: _removed, ...rest } = current
            return rest
          }
          return previous && sameSelectionView(previous, view) ? current : { ...current, [onMachineId]: view }
        }),
      handleRef: (handle) => {
        if (handle) sectionHandles.current.set(onMachineId, handle)
        else sectionHandles.current.delete(onMachineId)
      },
    }
    sectionCallbackCache.current.set(onMachineId, callbacks)
    return callbacks
  }

  function beginNewConversation() {
    beginSelectionIntent()
    setSelectedRailContext(null)
    clearSelection()
  }

  /** A machine's query cache: its scope's own, or the workbench's for the page's own machine. */
  function clientFor(onMachineId: string) {
    return machineScopes.get(onMachineId)?.queryClient ?? queryClient
  }

  /** A machine's loaded projects, from its cache. */
  function cachedProjects(onMachineId: string): ProjectSummary[] {
    return (
      clientFor(onMachineId)
        .getQueryData<{ pages: Array<{ projects: ProjectSummary[] }> }>(sessionQueryKeys.projects)
        ?.pages.flatMap((page) => page.projects) ?? []
    )
  }

  function showChat() {
    pushNextUrlRef.current = true
    setActiveAppNav('chat')
  }

  /** Shows the tools area with one of its tabs. */
  function revealTools() {
    setActiveAppNav('chat')
    setToolsOpen(true)
    setToolsOverlayOpen(true)
  }

  /** Opens a new terminal tab on a machine, in a directory (its home when null); every call is another shell. */
  function openTerminal(onMachineId: string, cwd: string | null) {
    if (!host.terminal) return
    setToolsArea((current) => addTab(current, current.focusedPaneId, { kind: 'terminal', id: defaultIdFactory(), machineId: onMachineId, cwd, terminalId: null }) ?? current)
    revealTools()
  }

  /** Opens a tab on a terminal that runs on a machine already (no tab here shows it): the tab attaches to it. */
  function openRunningTerminal(onMachineId: string, terminal: TerminalInfo) {
    if (!host.terminal) return
    setToolsArea((current) => addTab(current, current.focusedPaneId, { kind: 'terminal', id: defaultIdFactory(), machineId: onMachineId, cwd: terminal.cwd, terminalId: terminal.id }) ?? current)
    revealTools()
  }

  /** The sidebar's Terminal entry: shows the latest terminal tab, or opens one where the focused session works. */
  function toggleTerminal() {
    if (terminalShown) {
      if (toolsMode === 'rail') setToolsOverlayOpen(false)
      else setToolsOpen(false)
      return
    }
    const latest = terminalTabs(toolsArea).at(-1)
    if (!latest) return openTerminal(machineId, selectedSession?.currentCwd ?? selectedProject?.path ?? null)
    setToolsArea((current) => activateTab(focusPane(current, latest.pane.id), latest.pane.id, latest.tab.id))
    revealTools()
  }

  /** Closes a tools tab wherever it is now; closing the last one leaves Files and Changes for next time. */
  function closeToolsTab(tabId: string) {
    let closedLast = false
    setToolsArea((current) => {
      const pane = panes(current.root).find((candidate) => candidate.tabs.some((tab) => tab.id === tabId))
      if (!pane) return current
      const next = closeTab(current, pane.id, tabId)
      if (next) return next
      closedLast = true
      return defaultToolsArea()
    })
    if (closedLast) setToolsOpen(false)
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

  function startPendingProject(onMachineId: string, projectId: string) {
    beginSelectionIntent()
    setSelectedRailContext(null)
    setProjectChoiceOpen(false)
    selectProject(onMachineId, projectId)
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
    // A pane that is not focused keeps its machine.
    const paneTab = panes(mainAreaRef.current.root).find((candidate) => candidate.id === paneId)
    const paneMachineId = paneTab ? (activeTab(paneTab) as SessionTab).machineId : machineId
    setMainArea((area) => {
      const next = replaceActiveTab(area, paneId, sessionTab(paneMachineId, projectId, sessionId))
      return next ? { ...next, focusedPaneId: area.focusedPaneId } : area
    })
    void sectionHandles.current.get(paneMachineId)?.refreshVisibleWindows([projectId])
  }

  function handleSessionCreated(projectId: string, sessionId: string) {
    beginSelectionIntent()
    pushNextUrlRef.current = true
    setSelectedRailContext(null)
    pendingCreatedSelectionRef.current = { projectId, sessionId }
    selectSessionOwner(machineId, projectId, sessionId)
  }

  function revealRailSession(onMachineId: string, projectId: string, sessionId: string) {
    if (sidebarCollapsed) expandAppSidebar()
    setHighlightedRailSession({ machineId: onMachineId, projectId, sessionId })
    setHighlightedRailSeen(false)
  }

  /** Fork from a pane: its machine's section creates it, refreshes its lists and highlights it in the rail. */
  function handlePaneFork(paneMachineId: string, projectId: string, sessionId: string, upToMessageId: string) {
    const section = sectionHandles.current.get(paneMachineId)
    if (!section) return Promise.reject(new Error('That machine is not connected'))
    return section.forkSession(projectId, sessionId, upToMessageId)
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
  /** Per machine, the terminals a tab here shows (the sidebar lists only the others). */
  const openTerminalIdsByMachine = useMemo(() => {
    const byMachine = new Map<string, Set<string>>()
    for (const { tab } of terminalTabs(toolsArea)) {
      if (!tab.terminalId) continue
      const ids = byMachine.get(tab.machineId) ?? new Set<string>()
      ids.add(tab.terminalId)
      byMachine.set(tab.machineId, ids)
    }
    return byMachine
  }, [toolsArea])
  const sidebarCollapsed = effectiveSidebarWidth <= APP_SIDEBAR_COLLAPSE_WIDTH
  // The selected machine's section resolves the selection; until it reports, nothing is shown for it.
  const selectedProject = selectedView?.project
  const selectedSession = selectedView?.session
  useEffect(() => {
    if (selectedSession) knownSessionsRef.current.set(machineSessionKey(machineId, selectedSession.id), selectedSession)
    if (selectedProject) knownProjectsRef.current.set(machineProjectKey(machineId, selectedProject.id), selectedProject)
  }, [machineId, selectedProject, selectedSession])
  const workspaceTitle = selectedProject?.name ?? (selectedView?.loading ? 'Loading project…' : selectedProjectId ? 'Project' : '')
  const selectedSessionAvailable = Boolean(selectedSession)
  const pageTitle = activeAppNav === 'chat' ? (selectedSession?.title ?? selectedProject?.name) : APP_NAV_ITEMS.find((item) => item.key === activeAppNav)?.label
  const pageTitleLoading = activeAppNav === 'chat' && ((selectedSessionId && !selectedSession) || (selectedProjectId && !selectedProject))
  function backgroundPaneSession(paneMachineId: string, projectId: string | null, sessionId: string): SessionSummary | undefined {
    // The pane's machine's rail cache and pins, then its own summary query.
    const client = clientFor(paneMachineId)
    return (
      selectedSessionFromRailCache(client, projectId, sessionId) ??
      backgroundPaneInfo.get(machineSessionKey(paneMachineId, sessionId))?.session ??
      client.getQueryData<{ pins: SessionPin[] }>(sessionQueryKeys.sessionPins)?.pins.find((pin) => pin.session.id === sessionId)?.session ??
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
  function handleSelectSession(onMachineId: string, projectId: string, sessionId: string) {
    beginSelectionIntent()
    setSearchNavigation(null)
    if (onMachineId !== machineId || projectId !== selectedProjectId || sessionId !== selectedSessionId) {
      selectSessionOwner(onMachineId, projectId, sessionId)
    }
    showChat()
  }

  function openSessionTurn(onMachineId: string, projectId: string, location: SessionLocation) {
    if (onMachineId !== machineId || projectId !== selectedProjectId || location.sessionId !== selectedSessionId) {
      setSelectedRailContext(null)
      selectSessionOwner(onMachineId, projectId, location.sessionId)
      revealRailSession(onMachineId, projectId, location.sessionId)
    }
    const queryNonce = searchQueryNonceRef.current + 1
    searchQueryNonceRef.current = queryNonce
    setSearchNavigation(
      location.turnId ? { sessionId: location.sessionId, anchorTurnId: location.turnId, target: { kind: 'message', turnId: location.turnId, messageUuid: location.turnId, queryNonce } } : null,
    )
  }

  applyLocationSessionRef.current = async (location) => {
    if (!location) {
      // Back/forward to `/` restores the Project recorded on that entry: none is home, otherwise a pending new session.
      const state = navigation.location().state
      const projectId = historyProjectId(state)
      const onMachineId = historyMachineId(state) ?? machineId
      if (currentChatPath === '/' && projectId === selectedProjectId && onMachineId === machineId) return
      beginSelectionIntent()
      setSelectedRailContext(null)
      setSearchNavigation(null)
      if (projectId) selectProject(onMachineId, projectId)
      else clearSelection()
      return
    }
    const onMachineId = historyMachineId(navigation.location().state) ?? machineId
    if (chatPath(location) !== currentChatPath || onMachineId !== machineId) await openSessionLocation(location, onMachineId)
  }

  // The session's current Project is resolved by the server (a share or URL may predate a relocation).
  async function openSessionLocation(location: SessionLocation, onMachineId: string) {
    const intentId = beginSelectionIntent()
    if (onMachineId === machineId && location.sessionId === selectedSessionId && selectedProjectId) {
      openSessionTurn(machineId, selectedProjectId, location)
      return
    }
    urlResolvingIntentRef.current = intentId
    try {
      const machineApi = machineScopes.get(onMachineId)?.api
      if (!machineApi) {
        setToast({ message: 'That machine is not connected.', tone: 'error' })
        return
      }
      const resolved = await machineApi.fetchSessionProject(location.sessionId)
      if (pendingSessionRequestRef.current !== intentId) return
      if (!resolved) {
        setToast({ message: 'Session is no longer available.', tone: 'error' })
        return
      }
      openSessionTurn(onMachineId, resolved.projectId, location)
    } catch (error) {
      if (pendingSessionRequestRef.current === intentId) setToast({ message: error instanceof Error ? error.message : String(error), tone: 'error' })
    } finally {
      // Unresolved or superseded: the next render's URL sync replaces the URL with the current selection.
      if (urlResolvingIntentRef.current === intentId) urlResolvingIntentRef.current = null
      setUrlResolvedTick((tick) => tick + 1)
    }
  }

  // Search covers the selected machine (the dialog runs in its scope); a result opens on that machine.
  async function resolveSearchSelection(searchSelection: SearchSelection) {
    const intentId = beginSelectionIntent()
    const searchMachineId = machineId
    const searchApi = machineScopes.get(searchMachineId)?.api ?? api
    const searchClient = clientFor(searchMachineId)
    const sessionId = searchSelection.result.session.id
    let detail: ProjectSessionSearchResult['session'] | undefined
    try {
      const detailResponse = await searchApi.queryProjectSessions([{ projectId: searchSelection.result.project.id, limit: 1, selectedSessionId: sessionId }])
      if (pendingSessionRequestRef.current !== intentId) return
      const selectedWindow = Object.values(detailResponse.sessionsByProject).find((window) => window.selectedSessionDetail?.id === sessionId)
      detail = selectedWindow?.selectedSessionDetail ?? undefined
      if (!detail) {
        await resetSessionSearchCache(searchClient)
        if (pendingSessionRequestRef.current !== intentId) return
        setToast({ message: 'Session is no longer available.', tone: 'error' })
        return
      }
      setSelectedRailContext({
        machineId: searchMachineId,
        project: selectedWindow?.project ?? searchSelection.result.project,
        session: selectedWindow?.selectedSessionDetail ?? searchSelection.result.session,
      })
      if (searchSelection.kind === 'metadata') {
        setSearchNavigation(null)
        selectSessionOwner(searchMachineId, detail.projectId, sessionId)
        revealRailSession(searchMachineId, detail.projectId, sessionId)
        showChat()
        closeSearch(false)
        return
      }
      const { locator } = searchSelection.match
      if (!locator) return
      const page = await searchApi.fetchSessionTimeline(sessionId, { anchorTurnId: locator.turnId })
      if (pendingSessionRequestRef.current !== intentId) return
      searchClient.setQueryData(sessionQueryKeys.sessionTimeline(sessionId, locator.turnId), page)
      const turn = page.turns.find((item) => item.primaryUserUuid === locator.turnId)
      const targetExists =
        turn?.messages.some((message) => {
          if (typeof message !== 'object' || message === null || !('uuid' in message) || (message as { uuid?: unknown }).uuid !== locator.messageUuid) return false
          const payload = 'message' in message && typeof message.message === 'object' && message.message !== null ? (message.message as { content?: unknown }).content : undefined
          if (typeof payload === 'string') return locator.blockIndex === 0
          const block = Array.isArray(payload) ? payload[locator.blockIndex] : undefined
          return typeof block === 'object' && block !== null && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
        }) ?? false
      selectSessionOwner(searchMachineId, detail.projectId, sessionId)
      revealRailSession(searchMachineId, detail.projectId, sessionId)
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
        selectSessionOwner(searchMachineId, detail.projectId, sessionId)
        revealRailSession(searchMachineId, detail.projectId, sessionId)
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

  function handleOpenAccount() {
    navigation.push(`${appNavPath('settings')}#settings-account-heading`)
    setActiveAppNav('settings')
    requestAnimationFrame(() => document.getElementById('settings-account-heading')?.scrollIntoView({ block: 'start' }))
  }

  /** Makes `pane` the focused pane and points the selection at its session, on its machine. */
  function focusMainPane(pane: PaneNode) {
    const tab = activeTab(pane)
    setMainArea((area) => focusPane(area, pane.id))
    if (tab.kind !== 'session') return
    if (tab.projectId && tab.sessionId) handleSelectSession(tab.machineId, tab.projectId, tab.sessionId)
    else if (tab.projectId) startPendingProject(tab.machineId, tab.projectId)
    else {
      beginNewConversation()
      setSelection({ machineId: tab.machineId, projectId: null, sessionId: null })
    }
  }

  function closeMainPane(paneId: string) {
    const next = closePane(mainArea, paneId)
    if (!next) return
    setMainArea(next)
    if (next.focusedPaneId !== mainArea.focusedPaneId) focusMainPane(focusedPane(next))
  }

  /** Opens a rail session in a new pane beside `targetPaneId` (the focused pane by default), or focuses it if already open. */
  function openSessionInSplit(session: DraggedSession, targetPaneId = mainArea.focusedPaneId, side: SplitSide = 'right') {
    const onMachineId = session.machineId ?? ownMachineId
    const existing = paneForSession(mainArea, onMachineId, session.sessionId)
    if (existing) {
      focusMainPane(existing)
      return
    }
    const next = splitPane(mainArea, targetPaneId, side, sessionTab(onMachineId, session.projectId, session.sessionId))
    if (!next) return
    setMainArea(next)
    handleSelectSession(onMachineId, session.projectId, session.sessionId)
  }

  function dropSessionOnPane(paneId: string, zone: DropZone, session: DraggedSession) {
    if (zone !== 'center') {
      openSessionInSplit(session, paneId, zone)
      return
    }
    const onMachineId = session.machineId ?? ownMachineId
    const existing = paneForSession(mainArea, onMachineId, session.sessionId)
    if (existing) {
      focusMainPane(existing)
      return
    }
    setMainArea((area) => focusPane(area, paneId))
    handleSelectSession(onMachineId, session.projectId, session.sessionId)
  }

  /** What a main pane shows: the selection when focused, otherwise its own tab's session — each on its own machine. */
  function mainPaneIdentity(pane: PaneNode, focused: boolean) {
    const tab = activeTab(pane) as SessionTab
    const paneMachineId = focused ? machineId : tab.machineId
    const projectId = focused ? selectedProjectId : tab.projectId
    const sessionId = focused ? selectedSessionId : tab.sessionId
    const project = focused
      ? selectedProject
      : projectId
        ? (cachedProjects(paneMachineId).find((candidate) => candidate.id === projectId) ??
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
              {focused && selectedView?.error ? (
                <div className="panel error workspace-panel-error">Failed to load project sessions: {selectedView.error instanceof Error ? selectedView.error.message : 'unknown error'}</div>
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
                // Keyed by machine: a pane's queries are bound to the machine's cache it first rendered with.
                <MachineScopeProvider key={paneMachineId} scope={paneScope}>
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
                    setSelectedSessionId={focused ? setSelectedSessionId : () => {}}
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
                    refreshSessionLists={(projectIds, sessionIdOverride) => {
                      void sectionHandles.current.get(paneMachineId)?.refreshVisibleWindows(projectIds, sessionIdOverride)
                      refreshBackgroundPanes(paneMachineId, projectIds)
                    }}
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

  const sectionPanes = {
    split: mainPanes.length > 1,
    canOpenInSplit: mainPanes.length < AREA_MAX_PANES.main,
    openInSplit: (session: DraggedSession) => openSessionInSplit(session),
  }
  const showMachineHeaders = directory.machines.length > 1
  const machineNodes = (
    <>
      {directory.machines.map((machine) => {
        if (!machine.scope)
          return <MachineNode key={machine.id} label={machine.label} status={machine.status} onOpen={directory.onOpenMachine ? () => directory.onOpenMachine?.(machine.id) : undefined} />
        const callbacks = sectionCallbacks(machine.id)
        const onThisMachine = machineId === machine.id
        return (
          <MachineScopeProvider key={machine.id} scope={machine.scope}>
            <MachineSection
              machine={machine}
              showHeader={showMachineHeaders}
              selected={onThisMachine ? { projectId: selectedProjectId, sessionId: selectedSessionId } : null}
              openSessions={openSessionsByMachine.get(machine.id) ?? NO_OPEN_SESSIONS}
              intents={selectionIntents}
              actions={callbacks.actions}
              railContext={selectedRailContext?.machineId === machine.id ? selectedRailContext : null}
              highlighted={highlightedRailSession?.machineId === machine.id ? highlightedRailSession : null}
              panes={sectionPanes}
              onSelectProject={(projectId) => {
                beginSelectionIntent()
                pushNextUrlRef.current = true
                setSelectedRailContext(null)
                selectProject(machine.id, projectId)
              }}
              onSelectSession={(projectId, sessionId) => {
                if (selectedRailContext?.session.id !== sessionId) setSelectedRailContext(null)
                handleSelectSession(machine.id, projectId, sessionId)
              }}
              onHighlight={(session) => {
                setHighlightedRailSession({ machineId: machine.id, ...session })
                setHighlightedRailSeen(false)
              }}
              onHighlightedSeen={() => setHighlightedRailSeen(true)}
              onSignals={callbacks.onSignals}
              onRestarted={callbacks.onRestarted}
              onToast={setToast}
              onView={callbacks.onView}
              handleRef={callbacks.handleRef}
              onOpenMachine={directory.onOpenMachine ? () => directory.onOpenMachine?.(machine.id) : undefined}
              onOpenTerminal={host.terminal ? (cwd) => openTerminal(machine.id, cwd) : undefined}
              onOpenRunningTerminal={host.terminal ? (terminal) => openRunningTerminal(machine.id, terminal) : undefined}
              openTerminalIds={openTerminalIdsByMachine.get(machine.id)}
            />
          </MachineScopeProvider>
        )
      })}
      {directory.onAddMachine ? (
        <button type="button" className="machine-add" onClick={directory.onAddMachine}>
          + Add machine
        </button>
      ) : null}
    </>
  )
  // With several machines their sections scroll together (and each rail stops scrolling on its own); with one, its
  // rail is the sidebar's scroller as before.
  const projectsContent = showMachineHeaders ? <div className="machine-tree">{machineNodes}</div> : machineNodes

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
            <button className="app-sidebar-plus" type="button" onClick={beginNewSession} disabled={selectedView?.refreshingLists ?? false} aria-label="New Session" title="New Session">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 4v12M4 10h12" />
              </svg>
            </button>
          }
          projectsContent={projectsContent}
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
                        aria-label={tab.kind === 'terminal' ? `Terminal ${terminalTitle(tab.cwd, null)}` : TOOLS_TAB_LABEL[tab.kind]}
                        title={tab.kind === 'terminal' ? `Terminal ${tab.cwd ?? '~'}` : TOOLS_TAB_LABEL[tab.kind]}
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
                // Files and Changes follow the focused pane, so they belong to the selection's machine; keyed by
                // machine because their queries are bound to the cache they first rendered with.
                content: (
                  <ToolsArea
                    area={toolsArea}
                    onAreaChange={(next) => {
                      if (next) setToolsArea(next)
                      else setToolsOpen(false)
                    }}
                    visible={toolsShown}
                    project={{
                      scope: selectedScope ?? null,
                      projectId: selectedProjectId,
                      projectName: selectedProject?.name,
                      currentCwd: selectedSession?.currentCwd ?? selectedProject?.path ?? null,
                    }}
                    onTerminalConnectedChange={setTerminalConnected}
                    onTerminalIdChange={(tabId, terminalId) => setToolsArea((current) => setTerminalId(current, tabId, terminalId))}
                    onCloseTab={closeToolsTab}
                  />
                ),
              },
            ]}
          />
        </section>
        <section className="app-route-view" hidden={workspaceActive}>
          {activeAppNav === 'settings' ? <SettingsPage settings={settings} /> : <PlaceholderPage title={APP_NAV_ITEMS.find((item) => item.key === activeAppNav)?.label ?? 'Page'} />}
        </section>
      </div>
      {selectedScope ? (
        <MachineScopeProvider key={machineId} scope={selectedScope}>
          <SessionSearchDialog open={searchOpen} onClose={closeSearch} onSelect={resolveSearchSelection} />
        </MachineScopeProvider>
      ) : null}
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
            {cachedProjects(machineId).length > 0 ? (
              <div className="project-choice-list">
                {cachedProjects(machineId).map((project) => (
                  <button key={project.id} type="button" onClick={() => startPendingProject(machineId, project.id)}>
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
