// @vitest-environment jsdom

import type { BuildInfoResponse } from '@cotta/shared'
import { useQuery } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { createMachineScope, MachineScopeProvider, SAME_ORIGIN_MACHINE_ID, useMachineApi, useMachineScope } from './machine-scope'
import type { CottaTransport } from './transport'

afterEach(cleanup)

/** Both machines answer the same request under the same query key; only the version tells them apart. */
function buildInfo(version: string): BuildInfoResponse {
  return { version, commit: null, claudeCodeCliVersion: null, uptimeSeconds: 0 }
}

/** Reads one query through the machine API in scope, as any workbench view does. */
function VersionProbe() {
  const api = useMachineApi()
  const info = useQuery({ queryKey: ['build-info'], queryFn: api.fetchBuildInfo })
  if (info.isError) return <span>failed</span>
  return <span>{info.data?.version ?? 'loading'}</span>
}

/** A transport for one machine whose responses the test releases explicitly. */
function machineTransport() {
  const calls: string[] = []
  const pending: Array<{ path: string; resolve: (response: Response) => void }> = []
  const transport: CottaTransport = {
    fetch: (path) => {
      calls.push(path)
      return new Promise<Response>((resolve) => pending.push({ path, resolve }))
    },
    eventSource: () => {
      throw new Error('no event streams in this test')
    },
    webSocket: () => {
      throw new Error('no sockets in this test')
    },
    resolveUrl: (path) => path,
  }
  const respond = (response: Response) => {
    const next = pending.shift()
    if (!next) throw new Error('no request waiting')
    next.resolve(response)
  }
  return { transport, calls, respond, waiting: () => pending.length }
}

function twoMachines() {
  const a = machineTransport()
  const b = machineTransport()
  const scopeA = createMachineScope('m_a', a.transport)
  const scopeB = createMachineScope('m_b', b.transport)
  scopeA.queryClient.setDefaultOptions({ queries: { retry: false } })
  scopeB.queryClient.setDefaultOptions({ queries: { retry: false } })
  render(
    <>
      <section aria-label="machine A">
        <MachineScopeProvider scope={scopeA}>
          <VersionProbe />
        </MachineScopeProvider>
      </section>
      <section aria-label="machine B">
        <MachineScopeProvider scope={scopeB}>
          <VersionProbe />
        </MachineScopeProvider>
      </section>
    </>,
  )
  return { a, b, paneA: () => within(screen.getByRole('region', { name: 'machine A' })), paneB: () => within(screen.getByRole('region', { name: 'machine B' })) }
}

describe('machine scopes', () => {
  it('keep identical project paths, session ids and query keys apart', async () => {
    const { a, b, paneA, paneB } = twoMachines()
    await waitFor(() => expect(a.waiting() + b.waiting()).toBe(2))

    a.respond(Response.json(buildInfo('From A')))
    b.respond(Response.json(buildInfo('From B')))

    expect(await paneA().findByText('From A')).toBeTruthy()
    expect(await paneB().findByText('From B')).toBeTruthy()
    expect(paneA().queryByText('From B')).toBeNull()
    expect(paneB().queryByText('From A')).toBeNull()
    expect(a.calls).toEqual(['/api/build-info'])
    expect(b.calls).toEqual(['/api/build-info'])
  })

  it('lands a slow response only in the machine that was asked', async () => {
    const { a, b, paneA, paneB } = twoMachines()
    await waitFor(() => expect(a.waiting() + b.waiting()).toBe(2))

    // B answers first; A's slow answer arrives afterwards and must not overwrite B.
    b.respond(Response.json(buildInfo('From B')))
    expect(await paneB().findByText('From B')).toBeTruthy()
    a.respond(Response.json(buildInfo('Slow A')))

    expect(await paneA().findByText('Slow A')).toBeTruthy()
    expect(paneB().getByText('From B')).toBeTruthy()
    expect(paneB().queryByText('Slow A')).toBeNull()
  })

  it('confines a revoked machine to its own pane', async () => {
    const { a, b, paneA, paneB } = twoMachines()
    await waitFor(() => expect(a.waiting() + b.waiting()).toBe(2))

    a.respond(Response.json({ error: 'unauthorized' }, { status: 401 }))
    b.respond(Response.json(buildInfo('From B')))

    expect(await paneB().findByText('From B')).toBeTruthy()
    expect(paneA().queryByText('From B')).toBeNull()
    expect(await paneA().findByText('failed')).toBeTruthy()
  })

  it('defaults to the page’s own daemon outside any provider', () => {
    function Probe() {
      return <span>{useMachineScope().machineId}</span>
    }
    render(<Probe />)
    expect(screen.getByText(SAME_ORIGIN_MACHINE_ID)).toBeTruthy()
  })
})
