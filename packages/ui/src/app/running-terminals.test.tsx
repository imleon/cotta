// @vitest-environment jsdom

import type { TerminalInfo } from '@cotta/shared'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMachineScope, MachineScopeProvider } from '../client/machine-scope'
import type { CottaTransport } from '../client/transport'
import { RunningTerminals } from './running-terminals'

afterEach(cleanup)

const terminal = (id: string, cwd: string, attached = false): TerminalInfo => ({ id, cwd, createdAtMs: Date.now(), attached })

/** A machine whose terminal list the test sets, and which records the terminals closed. */
function machine(initial: TerminalInfo[]) {
  let terminals = initial
  const closed: string[] = []
  const lists = { count: 0 }
  const transport: CottaTransport = {
    fetch: async (path, init) => {
      if (path === '/api/terminals') {
        lists.count++
        return Response.json({ terminals })
      }
      const id = /^\/api\/terminals\/(.+)$/.exec(path)?.[1]
      if (id && init?.method === 'DELETE') {
        closed.push(decodeURIComponent(id))
        terminals = terminals.filter((candidate) => candidate.id !== decodeURIComponent(id))
        return Response.json({ ok: true })
      }
      return new Response(null, { status: 404 })
    },
    eventSource: () => {
      throw new Error('no event streams in this test')
    },
    webSocket: () => {
      throw new Error('no sockets in this test')
    },
    resolveUrl: (path) => path,
  }
  const scope = createMachineScope('m_a', transport)
  scope.queryClient.setDefaultOptions({ queries: { retry: false } })
  return {
    scope,
    closed,
    lists,
    set: (next: TerminalInfo[]) => {
      terminals = next
    },
  }
}

describe('running terminals', () => {
  it('list the terminals no tab here shows, to open again or close', async () => {
    const m = machine([terminal('t1', '/home/u/project'), terminal('t2', '/home/u/other', true), terminal('t3', '/home/u/shown')])
    const onOpen = vi.fn()
    render(
      <MachineScopeProvider scope={m.scope}>
        <RunningTerminals online openTerminalIds={new Set(['t3'])} onOpen={onOpen} />
      </MachineScopeProvider>,
    )
    await screen.findByText('project')
    expect(screen.getByText('other')).toBeTruthy()
    expect(screen.getByText('open elsewhere')).toBeTruthy()
    // A terminal a tab here shows is not listed.
    expect(screen.queryByText('shown')).toBeNull()

    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[0] as HTMLElement)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 't1', cwd: '/home/u/project' }))

    fireEvent.click(screen.getByRole('button', { name: 'Close the terminal in /home/u/other' }))
    await waitFor(() => expect(screen.queryByText('other')).toBeNull())
    expect(m.closed).toEqual(['t2'])
  })

  it('show nothing when there are none, or the machine is offline', async () => {
    const m = machine([])
    const { container, rerender } = render(
      <MachineScopeProvider scope={m.scope}>
        <RunningTerminals online openTerminalIds={new Set()} onOpen={vi.fn()} />
      </MachineScopeProvider>,
    )
    await waitFor(() => expect(m.lists.count).toBe(1))
    expect(container.textContent).toBe('')
    m.set([terminal('t1', '/home/u/project')])
    rerender(
      <MachineScopeProvider scope={m.scope}>
        <RunningTerminals online={false} openTerminalIds={new Set()} onOpen={vi.fn()} />
      </MachineScopeProvider>,
    )
    expect(container.textContent).toBe('')
  })

  it('list again when a tab here closes its terminal or opens one', async () => {
    const m = machine([terminal('t1', '/home/u/project')])
    const view = (open: Set<string>) => (
      <MachineScopeProvider scope={m.scope}>
        <RunningTerminals online openTerminalIds={open} onOpen={vi.fn()} />
      </MachineScopeProvider>
    )
    const { rerender } = render(view(new Set(['t1'])))
    await waitFor(() => expect(m.lists.count).toBe(1))
    // The tab closed its terminal: the machine no longer has it, and the list must not show it as running.
    m.set([])
    rerender(view(new Set()))
    await waitFor(() => expect(m.lists.count).toBe(2))
    expect(screen.queryByText('project')).toBeNull()
  })
})
