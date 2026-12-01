// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchProjectFile, ProjectFileHttpError } from '../api'
import { ExplorerPanel, type ExplorerSection, type ProjectFileTabs } from './project-files'
import { TerminalPanel } from './terminal-panel'

const terminalMocks = vi.hoisted(() => ({
  terminals: [] as Array<{
    open: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
    onData: ReturnType<typeof vi.fn>
    reset: ReturnType<typeof vi.fn>
    cols: number
    rows: number
  }>,
  sockets: [] as Array<{
    url: string
    close: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
    readyState: number
    onopen: (() => void) | null
    onmessage: ((event: MessageEvent) => void) | null
    onerror: (() => void) | null
    onclose: ((event: CloseEvent) => void) | null
  }>,
  fit: vi.fn(),
  resizeObservers: [] as Array<{ callback: ResizeObserverCallback }>,
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    open = vi.fn()
    write = vi.fn()
    reset = vi.fn()
    dispose = vi.fn()
    loadAddon = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    constructor() {
      terminalMocks.terminals.push(this)
    }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = terminalMocks.fit
  },
}))

vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  fetchProjectFile: vi.fn().mockResolvedValue({ path: 'README.md', content: '# Demo\n', size: 7, revision: '1' }),
  fetchProjectFileDiff: vi.fn().mockResolvedValue({ kind: 'text', hunks: [], truncated: false }),
  fetchProjectFileImage: vi.fn(),
  fetchProjectFiles: vi.fn().mockResolvedValue({ path: '', entries: [{ name: 'README.md', path: 'README.md', type: 'file' }], truncated: false }),
  fetchProjectFilesGit: vi.fn().mockResolvedValue({ available: true, changes: [], truncated: false, branch: 'main', worktree: { path: '/repo/cotta-worktree', name: 'cotta-worktree' } }),
  ProjectFileHttpError: class ProjectFileHttpError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
    ) {
      super(code)
    }
  },
}))

beforeEach(() => {
  terminalMocks.terminals.length = 0
  terminalMocks.sockets.length = 0
  terminalMocks.fit.mockClear()
  terminalMocks.resizeObservers.length = 0
  vi.mocked(fetchProjectFile).mockResolvedValue({ path: 'README.md', content: '# Demo\n', size: 7, revision: '1' })
  Element.prototype.scrollIntoView = vi.fn()
  globalThis.EventSource = class EventSource {
    onmessage: ((event: MessageEvent) => void) | null = null
    close() {}
  } as unknown as typeof EventSource
  globalThis.ResizeObserver = class ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      terminalMocks.resizeObservers.push({ callback })
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.WebSocket = class WebSocket {
    static readonly OPEN = 1
    static readonly CLOSED = 3
    readyState = WebSocket.OPEN
    binaryType = 'blob'
    onopen: (() => void) | null = null
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: (() => void) | null = null
    onclose: ((event: CloseEvent) => void) | null = null
    close = vi.fn(() => {
      this.readyState = WebSocket.CLOSED
    })
    send = vi.fn()
    constructor(readonly url: string) {
      terminalMocks.sockets.push(this)
    }
  } as unknown as typeof WebSocket
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ available: true, active: false }) }))
})

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
})

function renderPane(openFiles: ProjectFileTabs, onOpenFilesChange = vi.fn(), currentCwd: string | null = null, section: ExplorerSection = 'files') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <ExplorerPanel
        projectId="project"
        projectName="Project"
        currentCwd={currentCwd}
        openFiles={openFiles}
        onOpenFilesChange={onOpenFilesChange}
        previewWidth={null}
        onPreviewLayoutChange={vi.fn()}
        onFilesLayoutChange={vi.fn()}
        section={section}
        active
      />
    </QueryClientProvider>,
  )
  return onOpenFilesChange
}

type FetchCall = { url: string; method: string; body: unknown }

/** Answers the terminal routes; records every call. */
function terminalServer(options: { terminals?: string[] } = {}) {
  const calls: FetchCall[] = []
  const alive = new Set(options.terminals ?? [])
  let next = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (url === '/api/terminals' && method === 'POST') {
        const id = `t${++next}`
        alive.add(id)
        const cwd = (JSON.parse(String(init?.body)) as { cwd: string | null }).cwd ?? '/home/u'
        return Response.json({ terminal: { id, cwd, createdAtMs: 1, attached: false } }, { status: 201 })
      }
      if (url === '/api/terminals') return Response.json({ terminals: [...alive].map((id) => ({ id, cwd: '/p', createdAtMs: 1, attached: false })) })
      if (method === 'DELETE') {
        alive.delete(url.split('/').pop() ?? '')
        return Response.json({ ok: true })
      }
      return Response.json({}, { status: 404 })
    }),
  )
  return { calls, alive }
}

function renderTerminal(props: Partial<Parameters<typeof TerminalPanel>[0]> = {}) {
  const handlers = { onTerminalId: vi.fn(), onClose: vi.fn(), onConnectedChange: vi.fn() }
  const element = (overrides: Partial<Parameters<typeof TerminalPanel>[0]> = {}) => (
    <TerminalPanel machineId="same-origin" cwd="/p" terminalId={null} title="p" {...handlers} {...props} {...overrides} />
  )
  const view = render(element())
  return { ...handlers, rerender: (overrides: Partial<Parameters<typeof TerminalPanel>[0]>) => view.rerender(element(overrides)) }
}

const lastSocket = () => terminalMocks.sockets.at(-1)!

describe('a terminal tab', () => {
  it('starts a shell in its directory the first time it is shown, and carries input and output', async () => {
    const { calls } = terminalServer()
    const { onTerminalId, onConnectedChange } = renderTerminal()
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(1))
    expect(calls[0]).toMatchObject({ url: '/api/terminals', method: 'POST', body: { cwd: '/p', cols: 80, rows: 24 } })
    expect(onTerminalId).toHaveBeenCalledWith('t1')
    expect(lastSocket().url).toMatch(/\/api\/terminals\/t1\/socket$/)

    act(() => lastSocket().onopen?.())
    expect(onConnectedChange).toHaveBeenCalledWith(true)
    const terminal = terminalMocks.terminals.at(-1)!
    const sendInput = terminal.onData.mock.calls[0]?.[0] as (data: string) => void
    act(() => sendInput('ls\r'))
    expect(lastSocket().send).toHaveBeenCalledWith(JSON.stringify({ type: 'input', data: 'ls\r' }))
    const output = new TextEncoder().encode('hello').buffer
    act(() => lastSocket().onmessage?.({ data: output } as MessageEvent))
    expect(terminal.write).toHaveBeenCalledWith(new Uint8Array(output))
  })

  it('reattaches to its shell after a reload, and only once it is shown', async () => {
    const { calls } = terminalServer({ terminals: ['t9'] })
    const { rerender } = renderTerminal({ terminalId: 't9', open: false })
    await act(async () => {})
    expect(terminalMocks.sockets).toHaveLength(0)
    rerender({ open: true })
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(1))
    expect(lastSocket().url).toMatch(/\/api\/terminals\/t9\/socket$/)
    expect(calls.filter((call) => call.method === 'POST')).toEqual([])
  })

  it('offers a new shell once the shell exits', async () => {
    terminalServer()
    const { onTerminalId } = renderTerminal()
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(1))
    act(() => lastSocket().onclose?.({ code: 1000, reason: 'terminal exited' } as CloseEvent))
    expect(onTerminalId).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('The shell exited.')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Start a new shell' }))
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(2))
    expect(onTerminalId).toHaveBeenLastCalledWith('t2')
  })

  it('reconnects after a lost connection while the machine still has the shell, and says when it does not', async () => {
    const { alive } = terminalServer()
    renderTerminal()
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(1))
    act(() => lastSocket().onclose?.({ code: 1006, reason: '' } as CloseEvent))
    expect(screen.getByText('The connection to the machine was lost.')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    expect(terminalMocks.sockets).toHaveLength(2)

    alive.clear()
    act(() => lastSocket().onclose?.({ code: 1006, reason: '' } as CloseEvent))
    expect(await screen.findByText('This terminal has ended on the machine.')).toBeTruthy()
  })

  it('hangs up its shell when the tab is closed', async () => {
    const { calls } = terminalServer()
    const { onClose } = renderTerminal()
    await waitFor(() => expect(terminalMocks.sockets).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Close terminal' }))
    expect(calls.at(-1)).toMatchObject({ url: '/api/terminals/t1', method: 'DELETE' })
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('project file tabs', () => {
  it('exposes close as a separate button', async () => {
    const onOpenFilesChange = renderPane({ project: { tabs: [{ name: 'README.md', path: 'README.md', type: 'file' }], selectedPath: 'README.md' } })

    await userEvent.click(screen.getByRole('button', { name: 'Close README.md' }))

    expect(onOpenFilesChange).toHaveBeenCalledWith({ project: { tabs: [], selectedPath: null } })
  })

  it('clears stale deleted status after the file is restored', async () => {
    const onOpenFilesChange = renderPane({ project: { tabs: [{ name: 'README.md', path: 'README.md', type: 'file', gitStatus: 'deleted' }], selectedPath: 'README.md' } })

    await waitFor(() =>
      expect(onOpenFilesChange).toHaveBeenLastCalledWith({ project: { tabs: [{ name: 'README.md', path: 'README.md', type: 'file', gitStatus: undefined }], selectedPath: 'README.md' } }),
    )
  })

  it('clears stale deleted status when a binary file is restored', async () => {
    vi.mocked(fetchProjectFile).mockRejectedValueOnce(new ProjectFileHttpError(415, 'file_not_text'))
    const onOpenFilesChange = renderPane({ project: { tabs: [{ name: 'archive.zip', path: 'archive.zip', type: 'file', gitStatus: 'deleted' }], selectedPath: 'archive.zip' } })

    await waitFor(() =>
      expect(onOpenFilesChange).toHaveBeenLastCalledWith({ project: { tabs: [{ name: 'archive.zip', path: 'archive.zip', type: 'file', gitStatus: undefined }], selectedPath: 'archive.zip' } }),
    )
  })

  it('shows the worktree in Files and the branch in Changes from git data', async () => {
    renderPane({ project: { tabs: [], selectedPath: null } })
    expect(screen.getByLabelText('Project files')).toBeTruthy()
    expect(await screen.findByLabelText('Worktree: cotta-worktree')).toBeTruthy()
    expect(screen.queryByText('Changes')).toBeNull()
    cleanup()

    renderPane({ project: { tabs: [], selectedPath: null } }, vi.fn(), null, 'changes')
    expect(screen.getByLabelText('Project changes')).toBeTruthy()
    expect(await screen.findByLabelText('Branch: main')).toBeTruthy()
    expect(screen.queryByText('Directory')).toBeNull()
  })
})
