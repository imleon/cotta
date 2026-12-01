// @vitest-environment jsdom

import type { ListVersionsEvent } from '@cotta/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CottaApi } from './api'
import * as apiModule from './api'
import { type MachineDirectory, MachineDirectoryProvider, type MachineScope, MachineScopeProvider } from './client/machine-scope'
import { browserHost, memoryNavigation, type WorkbenchHost, WorkbenchHostProvider } from './host/workbench-host'
import { WorkspaceShell } from './workbench'

const mocks = vi.hoisted(() => ({
  rename: vi.fn(),
  sessions: vi.fn(),
  projects: vi.fn(),
  pins: vi.fn(),
  resolved: vi.fn(),
  rejected: vi.fn(),
  connectListVersions: vi.fn<(onEvent: (event: ListVersionsEvent) => void, onError?: () => void, openSessions?: Array<{ projectId: string; sessionId: string }>) => { close: () => void }>(() => ({
    close: vi.fn(),
  })),
  sessionProject: vi.fn(),
  // Per machine: what its project list and selected-project query return for a selection on it.
  data: vi.fn<(machineId: string, selection: { selectedProjectId: string | null; selectedSessionId: string | null }) => unknown>(),
}))

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  fetchAuthSession: async () => ({ authenticated: true, user: { login: 'imleon', name: null, avatarUrl: null } }),
  fetchSettings: async () => ({ settings: { defaultModel: 'default', defaultEffort: 'medium', useOneMillionContext: true } }),
  fetchProjects: mocks.projects,
  fetchSessionPins: mocks.pins,
  renameSession: mocks.rename,
  queryProjectSessions: mocks.sessions,
  connectListVersions: mocks.connectListVersions,
  fetchSessionProject: mocks.sessionProject,
}))
vi.mock('./app/session-history', async (importOriginal) => {
  const { useMachineScope } = await import('./client/machine-scope')
  return {
    ...(await importOriginal<typeof import('./app/session-history')>()),
    useProjectSessionData: (selection: { selectedProjectId: string | null; selectedSessionId: string | null }) => mocks.data(useMachineScope().machineId, selection),
    ProjectSessionRail: ({
      onRenameSession,
      onSelectSession,
    }: {
      onRenameSession: (projectId: string, sessionId: string, title: string) => Promise<void>
      onSelectSession: (projectId: string, sessionId: string) => void
    }) => (
      <>
        <button type="button" onClick={() => void onRenameSession('project', 'session', 'New title').then(mocks.resolved, mocks.rejected)}>
          Submit rename
        </button>
        <button type="button" onClick={() => onSelectSession('project', 'session')}>
          Select session
        </button>
      </>
    ),
  }
})
vi.mock('./app/workspace-panel', () => ({
  // Each pane exposes what it was given and the callbacks it would call, labelled by the session it shows.
  WorkspacePanel: ({
    chatHeader,
    selectedSessionId,
    transcriptSignal,
    onSessionCreated,
  }: {
    chatHeader: ReactElement
    selectedSessionId: string | null
    transcriptSignal: unknown
    onSessionCreated: (projectId: string, sessionId: string) => void
  }) => (
    <>
      {chatHeader}
      <span data-testid={`signal ${selectedSessionId ?? 'draft'}`}>{transcriptSignal ? JSON.stringify(transcriptSignal) : ''}</span>
      <button type="button" onClick={() => onSessionCreated('project', 'created')}>
        Create from {selectedSessionId ?? 'draft'}
      </button>
    </>
  ),
  WorkspacePaneToggleIcon: () => null,
}))
vi.mock('./app/terminal-panel', () => ({
  TerminalPanel: ({ open, onClose, onConnectedChange }: { open: boolean; onClose: () => void; onConnectedChange: (connected: boolean) => void }) => (
    <div hidden={!open}>
      <div>Terminal connected</div>
      <button type="button" onClick={() => onConnectedChange(true)}>
        Connect terminal
      </button>
      <button type="button" onClick={onClose}>
        Close terminal
      </button>
    </div>
  ),
  // Every terminal tab is named "Terminal" here; the real names (directory, machine) are tested with the panel.
  terminalTitle: () => 'Terminal',
}))
vi.mock('./app/session-search-dialog', () => ({ SessionSearchDialog: () => null }))

/**
 * A machine's project list (one project named `projectName`) and the selected project's sessions, titled from
 * `titles` by session id (a session without a title is not in the list).
 */
function projectData(projectName: string, titles: Record<string, string>) {
  return ({ selectedProjectId, selectedSessionId }: { selectedProjectId: string | null; selectedSessionId: string | null }) => ({
    projectList: [{ id: 'project', name: projectName }],
    projectsQuery: {},
    selectedProjectSessionsQuery: selectedProjectId
      ? {
          data: {
            project: { id: 'project', name: projectName },
            sessions: selectedSessionId && titles[selectedSessionId] ? [{ id: selectedSessionId, title: titles[selectedSessionId], lastActivityAt: 0 }] : [],
            hasMore: false,
            nextCursor: null,
          },
        }
      : {},
  })
}

const queryClient = new QueryClient()
const app = (
  <QueryClientProvider client={queryClient}>
    <main className="shell">
      <WorkspaceShell />
    </main>
  </QueryClientProvider>
)
beforeEach(() => {
  mocks.rename.mockReset().mockResolvedValue({ ok: true })
  mocks.sessions.mockReset().mockResolvedValue({ sessionsByProject: { project: { sessions: [], hasMore: false, nextCursor: null } } })
  mocks.projects.mockReset().mockResolvedValue({ projects: [], hasMore: false, nextCursor: null })
  mocks.pins.mockReset().mockResolvedValue({ pins: [] })
  mocks.resolved.mockClear()
  mocks.rejected.mockClear()
  mocks.sessionProject.mockReset().mockResolvedValue({ projectId: 'project' })
  mocks.data.mockReset().mockImplementation((_machineId, selection) => projectData('Project', {})(selection))
  mocks.connectListVersions.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // The URL selects a session; each test starts at home unless it says otherwise.
  window.history.replaceState(null, '', '/')
  // A selected project opens Files, which watches the project over an event stream; jsdom has none.
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    },
  )
})
afterEach(() => {
  cleanup()
  // The workbench layout is remembered per browser tab; each test starts from the default layout.
  window.sessionStorage.clear()
  queryClient.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('terminal visibility', () => {
  it('opens the machine terminal from ?terminal=1, keeps it while selecting a session, and closes its tab', async () => {
    window.history.replaceState(null, '', '/?terminal=1&view=details#turn')
    render(app)
    await screen.findByRole('button', { name: 'Close terminal' })

    fireEvent.click(screen.getByRole('button', { name: 'Select session' }))

    await waitFor(() => expect(window.location.pathname).toBe('/s/session'))
    expect(screen.getByRole('button', { name: 'Close terminal' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Close terminal' }))

    expect(screen.queryByRole('button', { name: 'Close terminal' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Terminal' })).toBeNull()
  })
  it('toggles the machine terminal from its sidebar control as a tools tab, without touching the URL', async () => {
    window.history.replaceState(null, '', '/')
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))

    expect(await screen.findByRole('button', { name: 'Close terminal' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true')
    expect(window.location.search).toBe('')

    // A second click hides the tools area; the terminal tab stays (mounted, hidden).
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    expect(screen.queryByRole('button', { name: 'Close terminal' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    expect(await screen.findByRole('button', { name: 'Close terminal' })).toBeTruthy()
    expect(screen.getAllByRole('tab', { name: 'Terminal' })).toHaveLength(1)
  })

  it('does not show Terminal on a non-workspace route', async () => {
    window.history.replaceState(null, '', '/settings?terminal=1')
    render(app)

    await screen.findByRole('heading', { name: 'Settings' })

    expect(document.querySelector<HTMLElement>('.apps-view')?.hidden).toBe(true)
    expect(screen.queryByRole('button', { name: 'Close terminal' })).toBeNull()
  })

  it('shows a Terminal badge after connect and keeps it when hidden', async () => {
    window.history.replaceState(null, '', '/')
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Connect terminal' }))

    expect(screen.getByLabelText('1 connected terminal').textContent).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))

    expect(screen.queryByRole('button', { name: 'Close terminal' })).toBeNull()
    expect(screen.getByLabelText('1 connected terminal').textContent).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }))

    expect(await screen.findByText('Terminal connected')).toBeTruthy()
  })
})

describe('workbench host', () => {
  function memoryHost(initialUrl: string, terminal: boolean) {
    const navigation = memoryNavigation(initialUrl)
    const host: WorkbenchHost = { ...browserHost({ terminal }), navigation, setTitle: vi.fn(), setStatusIcon: vi.fn() }
    return { host, navigation }
  }

  it('drives its own history and title, leaving the page URL alone', async () => {
    window.history.replaceState(null, '', '/page-url')
    const { host, navigation } = memoryHost('/', true)
    render(<WorkbenchHostProvider host={host}>{app}</WorkbenchHostProvider>)
    await screen.findByRole('button', { name: 'Submit rename' })

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }))
    await screen.findByRole('heading', { name: 'Settings' })
    expect(navigation.location().pathname).toBe('/settings')
    await waitFor(() => expect(host.setTitle).toHaveBeenLastCalledWith('Settings · Cotta'))
    expect(host.setStatusIcon).toHaveBeenCalledWith(null)

    act(() => navigation.back())
    expect(await screen.findByRole('button', { name: 'Submit rename' })).toBeTruthy()
    expect(navigation.location().pathname).toBe('/')
    expect(window.location.pathname).toBe('/page-url')
  })

  it('offers no terminal when the host has none, even when asked for one or remembered', async () => {
    window.sessionStorage.setItem(
      'cotta.workbench-layout',
      JSON.stringify({
        tools: {
          kind: 'tools',
          focusedPaneId: 'p',
          root: {
            type: 'pane',
            id: 'p',
            activeTabId: 't',
            tabs: [
              { kind: 'terminal', id: 't', machineId: 'same-origin', cwd: null },
              { kind: 'files', id: 'f' },
            ],
          },
        },
        toolsOpen: true,
      }),
    )
    // The remembered layout does restore its terminal tab where terminals exist.
    render(<WorkbenchHostProvider host={memoryHost('/', true).host}>{app}</WorkbenchHostProvider>)
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeTruthy()
    cleanup()

    const { host } = memoryHost('/?terminal=1', false)
    render(<WorkbenchHostProvider host={host}>{app}</WorkbenchHostProvider>)
    await screen.findByRole('button', { name: 'Submit rename' })

    expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Terminal' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close terminal' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Files' })).toBeTruthy()
  })
})

describe('list version connection', () => {
  it('stays connected across unrelated rerenders', async () => {
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })
    await waitFor(() => expect(app.props.client.getQueryState(['session-pins'])?.status).toBe('success'))
    const connections = mocks.connectListVersions.mock.calls.length

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit rename' }))
    })

    await waitFor(() => expect(mocks.resolved).toHaveBeenCalledTimes(1))
    expect(mocks.connectListVersions).toHaveBeenCalledTimes(connections)
    expect(mocks.sessions).toHaveBeenCalledTimes(1)
  })

  it('refetches pins for a session activity version', async () => {
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })
    await waitFor(() => expect(app.props.client.getQueryState(['session-pins'])?.status).toBe('success'))
    const onEvent = mocks.connectListVersions.mock.calls.at(-1)?.[0]
    if (!onEvent) throw new Error('List version callback was not registered')
    const baseEvent: ListVersionsEvent = {
      epoch: '00000000-0000-4000-8000-000000000001',
      projectsVersion: 0,
      projectVersions: [],
      sessionVersions: [],
      subagentVersions: [],
      sessionChanges: [],
    }

    await act(async () => onEvent(baseEvent))
    await waitFor(() => expect(mocks.pins).toHaveBeenCalledTimes(2))

    await act(async () =>
      onEvent({
        ...baseEvent,
        projectVersions: [{ projectId: 'project', version: 1 }],
        sessionVersions: [{ projectId: 'project', sessionId: 'session', version: 'activity-v1' }],
      }),
    )
    await waitFor(() => expect(mocks.pins).toHaveBeenCalledTimes(3))
  })
})

describe('workspace header', () => {
  it('shows the complete project and session identity in a native tooltip', async () => {
    mocks.data.mockImplementation((_machineId, selection) => projectData('coconut', { session: 'A long session title' })(selection))

    window.history.replaceState(null, '', '/s/session')
    render(app)

    await waitFor(() => expect(document.querySelector('.project-session-title')?.getAttribute('title')).toBe('coconut / A long session title'))
  })
})

describe('workbench layout', () => {
  it("restores the tab's panes, titling a pane outside the focus from its own summary", async () => {
    const tab = (id: string, sessionId: string) => ({ kind: 'session', id, machineId: 'same-origin', projectId: 'project', sessionId })
    const main = {
      kind: 'main',
      focusedPaneId: 'pane-a',
      root: {
        type: 'split',
        id: 'split',
        direction: 'row',
        sizes: [50, 50],
        children: [
          { type: 'pane', id: 'pane-a', tabs: [tab('tab-a', 'session')], activeTabId: 'tab-a' },
          { type: 'pane', id: 'pane-b', tabs: [tab('tab-b', 'other')], activeTabId: 'tab-b' },
        ],
      },
    }
    window.sessionStorage.setItem('cotta.workbench-layout', JSON.stringify({ main, tools: null, toolsOpen: false }))
    mocks.data.mockImplementation((_machineId, selection) => projectData('coconut', { session: 'Focused' })(selection))
    mocks.sessions.mockResolvedValue({
      sessionsByProject: { project: { sessions: [], hasMore: false, nextCursor: null, selectedSessionDetail: { id: 'other', projectId: 'project', title: 'Background', occupiedStatus: 'waiting' } } },
    })

    window.history.replaceState(null, '', '/s/session')
    render(app)

    await waitFor(() => expect([...document.querySelectorAll('.project-session-title')].map((title) => title.getAttribute('title'))).toEqual(['coconut / Focused', 'coconut / Background']))
    expect(mocks.sessions).toHaveBeenCalledWith([{ projectId: 'project', limit: 1, selectedSessionId: 'other' }])
    expect([...document.querySelectorAll('.workspace-panel')].map((pane) => pane.getAttribute('data-waiting'))).toEqual([null, 'true'])
    expect(JSON.parse(window.sessionStorage.getItem('cotta.workbench-layout') ?? '{}').main.focusedPaneId).toBe('pane-a')
  })
})

describe('pane isolation', () => {
  const tab = (id: string, sessionId: string | null) => ({ kind: 'session', id, machineId: 'same-origin', projectId: 'project', sessionId })
  function storeTwoPanes(left: string | null, right: string | null, focusedPaneId: 'pane-a' | 'pane-b') {
    const main = {
      kind: 'main',
      focusedPaneId,
      root: {
        type: 'split',
        id: 'split',
        direction: 'row',
        sizes: [50, 50],
        children: [
          { type: 'pane', id: 'pane-a', tabs: [tab('tab-a', left)], activeTabId: 'tab-a' },
          { type: 'pane', id: 'pane-b', tabs: [tab('tab-b', right)], activeTabId: 'tab-b' },
        ],
      },
    }
    window.sessionStorage.setItem('cotta.workbench-layout', JSON.stringify({ main, tools: null, toolsOpen: false }))
  }
  function selectionOf(sessionId: string | null) {
    mocks.data.mockImplementation((_machineId, selection) => projectData('coconut', sessionId ? { [sessionId]: sessionId, created: 'created' } : { created: 'created' })(selection))
  }
  const storedPanes = () => {
    const main = JSON.parse(window.sessionStorage.getItem('cotta.workbench-layout') ?? '{}').main
    return { focused: main.focusedPaneId as string, sessions: main.root.children.map((pane: { tabs: Array<{ sessionId: string | null }> }) => pane.tabs[0]?.sessionId ?? null) }
  }

  it('puts a session created by a pane that lost focus into that pane, leaving the focus where it is', async () => {
    storeTwoPanes(null, 'other', 'pane-b')
    selectionOf('other')
    window.history.replaceState(null, '', '/s/other')
    render(app)

    fireEvent.click(await screen.findByRole('button', { name: 'Create from draft' }))

    await waitFor(() => expect(storedPanes()).toEqual({ focused: 'pane-b', sessions: ['created', 'other'] }))
    expect(window.location.pathname).toBe('/s/other')
  })

  it('selects a session created by the focused pane, so the URL and rail follow it', async () => {
    storeTwoPanes('other', null, 'pane-b')
    selectionOf(null)
    window.history.replaceState(null, '', '/')
    render(app)

    fireEvent.click(await screen.findByRole('button', { name: 'Create from draft' }))

    await waitFor(() => expect(window.location.pathname).toBe('/s/created'))
    expect(storedPanes()).toEqual({ focused: 'pane-b', sessions: ['other', 'created'] })
  })

  it('delivers a session change only to the pane showing that session, focused or not', async () => {
    storeTwoPanes('session', 'other', 'pane-a')
    selectionOf('session')
    window.history.replaceState(null, '', '/s/session')
    render(app)
    await screen.findByTestId('signal other')
    // The stream watches every open session, the focused one first.
    const openSessions = mocks.connectListVersions.mock.calls.at(-1)?.[2]
    expect(openSessions).toEqual([
      { projectId: 'project', sessionId: 'session' },
      { projectId: 'project', sessionId: 'other' },
    ])
    const onEvent = mocks.connectListVersions.mock.calls.at(-1)?.[0]
    if (!onEvent) throw new Error('List version callback was not registered')

    await act(async () =>
      onEvent({
        epoch: '00000000-0000-4000-8000-000000000001',
        projectsVersion: 0,
        projectVersions: [],
        sessionVersions: [],
        subagentVersions: [],
        sessionChanges: [{ projectId: 'project', sessionId: 'other', kind: 'changed', version: 'v2', reset: false, invalidateFromTurnId: null }],
      }),
    )

    expect(screen.getByTestId('signal other').textContent).toContain('"version":"v2"')
    expect(screen.getByTestId('signal session').textContent).toBe('')
  })
})

describe('rename completion boundary', () => {
  it.each(['success', 'sessions failure', 'pins failure', 'rename failure'] as const)('keeps the authoritative rename outcome for %s', async (scenario) => {
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })
    await waitFor(() => expect(app.props.client.getQueryState(['session-pins'])?.status).toBe('success'))
    const failure = new Error(`${scenario}: request failed`)
    if (scenario === 'sessions failure') mocks.sessions.mockRejectedValue(failure)
    if (scenario === 'pins failure') mocks.pins.mockRejectedValue(failure)
    if (scenario === 'rename failure') mocks.rename.mockRejectedValue(failure)
    const pinCallsBeforeRename = mocks.pins.mock.calls.length

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Submit rename' }))
    })

    expect(mocks.rename).toHaveBeenCalledExactlyOnceWith('project', 'session', 'New title')
    if (scenario === 'rename failure') {
      await waitFor(() => expect(mocks.rejected).toHaveBeenCalledExactlyOnceWith(failure))
      expect(mocks.resolved).not.toHaveBeenCalled()
      expect(mocks.sessions).not.toHaveBeenCalled()
      expect(mocks.pins).toHaveBeenCalledTimes(pinCallsBeforeRename)
      expect(screen.getByRole('status').textContent).toBe(`Failed to rename session: ${failure.message}`)
    } else {
      await waitFor(() => expect(mocks.resolved).toHaveBeenCalledTimes(1))
      expect(mocks.rejected).not.toHaveBeenCalled()
      expect(mocks.sessions).toHaveBeenCalledWith([{ projectId: 'project', limit: 10 }])
      expect(mocks.pins).toHaveBeenCalledTimes(pinCallsBeforeRename + 1)
      expect(screen.getByRole('status').textContent).toBe(scenario === 'success' ? 'Session renamed' : 'Session renamed, but lists could not be refreshed.')
    }
  })
})

describe('machines in one workbench', () => {
  // Both machines hold the same project and session ids; only the machine tells them apart.
  const tab = (id: string, machineId: string) => ({ kind: 'session', id, machineId, projectId: 'project', sessionId: 'session' })
  function machineB() {
    const listeners: Array<(event: ListVersionsEvent) => void> = []
    const api = {
      fetchSettings: vi.fn(async () => ({ settings: { defaultModel: 'default', defaultEffort: 'medium', useOneMillionContext: true } })),
      fetchAuthSession: vi.fn(async () => ({ authenticated: true, user: { login: 'imleon', name: null, avatarUrl: null } })),
      fetchSessionPins: vi.fn(async () => ({ pins: [] })),
      fetchProjects: vi.fn(async () => ({ projects: [], hasMore: false, nextCursor: null })),
      ensureSessionRuntime: vi.fn(() => new Promise(() => {})),
      queryProjectSessions: vi.fn(async () => ({
        sessionsByProject: {
          project: { project: { id: 'project', name: 'on-b' }, sessions: [], hasMore: false, nextCursor: null, selectedSessionDetail: { id: 'session', projectId: 'project', title: 'From B' } },
        },
      })),
      connectListVersions: vi.fn((onEvent: (event: ListVersionsEvent) => void, _onError?: () => void, _openSessions?: Array<{ projectId: string; sessionId: string }>) => {
        listeners.push(onEvent)
        return { close: vi.fn() }
      }),
    }
    const scope: MachineScope = { machineId: 'm_b', api: api as unknown as CottaApi, queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }
    return { api, scope, emit: (event: ListVersionsEvent) => listeners.at(-1)?.(event) }
  }
  function restoreLayout() {
    const main = {
      kind: 'main',
      focusedPaneId: 'pane-a',
      root: {
        type: 'split',
        id: 'split',
        direction: 'row',
        sizes: [50, 50],
        children: [
          { type: 'pane', id: 'pane-a', tabs: [tab('tab-a', 'same-origin')], activeTabId: 'tab-a' },
          { type: 'pane', id: 'pane-b', tabs: [tab('tab-b', 'm_b')], activeTabId: 'tab-b' },
        ],
      },
    }
    window.sessionStorage.setItem('cotta.workbench-layout', JSON.stringify({ main, tools: null, toolsOpen: false }))
    window.history.replaceState(null, '', '/s/session')
  }
  function renderTwoMachines() {
    const b = machineB()
    mocks.data.mockImplementation((machineId, selection) => (machineId === 'm_b' ? projectData('on-b', { session: 'From B' }) : projectData('coconut', { session: 'From A' }))(selection))
    const own: MachineScope = { machineId: 'same-origin', api: apiModule as CottaApi }
    const directory: MachineDirectory = {
      machines: [
        { id: 'same-origin', label: 'This Mac', status: 'online', scope: own },
        { id: 'm_b', label: 'devbox', status: 'online', scope: b.scope },
      ],
    }
    render(
      <QueryClientProvider client={queryClient}>
        <MachineDirectoryProvider directory={directory}>
          <MachineScopeProvider scope={own}>
            <main className="shell">
              <WorkspaceShell />
            </main>
          </MachineScopeProvider>
        </MachineDirectoryProvider>
      </QueryClientProvider>,
    )
    return b
  }
  const titles = () => [...document.querySelectorAll('.project-session-title')].map((title) => title.getAttribute('title'))
  const focusedPaneId = () => JSON.parse(window.sessionStorage.getItem('cotta.workbench-layout') ?? '{}').main.focusedPaneId

  it("asks each pane's own machine for its session and delivers that machine's signals only to it", async () => {
    restoreLayout()
    const b = renderTwoMachines()

    await waitFor(() => expect(titles()).toEqual(['coconut / From A', 'on-b / From B']))
    expect(b.api.queryProjectSessions).toHaveBeenCalledWith([{ projectId: 'project', limit: 1, selectedSessionId: 'session' }])
    expect(mocks.sessions).not.toHaveBeenCalledWith([{ projectId: 'project', limit: 1, selectedSessionId: 'session' }])
    // Each machine's stream watches its own pane's session.
    expect(mocks.connectListVersions.mock.calls.at(-1)?.[2]).toEqual([{ projectId: 'project', sessionId: 'session' }])
    await waitFor(() => expect(b.api.connectListVersions).toHaveBeenCalled())
    expect(b.api.connectListVersions.mock.calls.at(-1)?.[2]).toEqual([{ projectId: 'project', sessionId: 'session' }])

    await act(async () =>
      b.emit({
        epoch: '00000000-0000-4000-8000-000000000002',
        projectsVersion: 0,
        projectVersions: [],
        sessionVersions: [],
        subagentVersions: [],
        sessionChanges: [{ projectId: 'project', sessionId: 'session', kind: 'changed', version: 'on-b', reset: false, invalidateFromTurnId: null }],
      }),
    )
    const [signalA, signalB] = screen.getAllByTestId('signal session')
    expect(signalB?.textContent).toContain('"version":"on-b"')
    expect(signalA?.textContent).toBe('')
  })

  it('moves the selection to the machine of a pane that is pressed, keeping the other pane on its own', async () => {
    restoreLayout()
    renderTwoMachines()
    await waitFor(() => expect(titles()).toEqual(['coconut / From A', 'on-b / From B']))

    fireEvent.pointerDown(document.querySelectorAll('.workspace-panel')[1] as Element)

    await waitFor(() => expect(focusedPaneId()).toBe('pane-b'))
    expect(window.history.state).toEqual({ machineId: 'm_b' })
    expect(window.location.pathname).toBe('/s/session')
    await waitFor(() => expect(titles()).toEqual(['coconut / From A', 'on-b / From B']))
  })

  it("lists every machine with its own projects, and opens a session from a machine's rail on that machine", async () => {
    window.history.replaceState(null, '', '/')
    renderTwoMachines()

    expect(await screen.findByRole('button', { name: /This Mac/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /devbox/ }).getAttribute('aria-expanded')).toBe('true')
    const [, selectOnB] = screen.getAllByRole('button', { name: 'Select session' })
    fireEvent.click(selectOnB as Element)

    await waitFor(() => expect(titles()).toEqual(['on-b / From B']))
    expect(window.history.state).toEqual({ machineId: 'm_b' })
    expect(window.location.pathname).toBe('/s/session')
  })

  it('shows no machine nodes with only its own machine', async () => {
    window.history.replaceState(null, '', '/')
    render(app)
    await screen.findByRole('button', { name: 'Submit rename' })

    expect(document.querySelector('.machine-node')).toBeNull()
  })

  it('shows a pane whose machine is not connected as such', async () => {
    restoreLayout()
    render(app)

    expect(await screen.findByText(/machine is not connected/)).toBeTruthy()
    expect(screen.getAllByTestId('signal session')).toHaveLength(1)
  })
})
