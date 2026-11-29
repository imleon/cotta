// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AreaView } from './area-view'
import { closePane, createArea, type SessionTab, splitPane } from './layout-model'

beforeAll(() => {
  // jsdom has no layout engine; the panel library only needs these to exist.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

afterEach(cleanup)

const session = (sessionId: string): SessionTab => ({ kind: 'session', id: `tab-${sessionId}`, machineId: 'm1', projectId: 'p1', sessionId })

function ids() {
  let next = 0
  return () => `n${++next}`
}

describe('AreaView', () => {
  it('keeps the existing pane mounted when the area splits', () => {
    const newId = ids()
    const mounts: string[] = []
    function Probe({ id }: { id: string }) {
      useEffect(() => {
        mounts.push(id)
      }, [id])
      return <section aria-label={id}>pane</section>
    }
    const single = createArea('main', session('s1'), newId)
    const split = splitPane(single, single.focusedPaneId, 'right', session('s2'), newId)
    if (!split) throw new Error('split failed')
    const render_ = (area: typeof single) => <AreaView area={area} onSplitSizesChange={vi.fn()} renderPane={(pane) => <Probe id={pane.id} />} />

    const view = render(render_(single))
    view.rerender(render_(split))

    expect(mounts).toEqual([single.focusedPaneId, split.focusedPaneId])
  })

  it('keeps every pane mounted when a split nests a pane in the other direction, and drops a closed pane', () => {
    const newId = ids()
    const mounts: string[] = []
    const unmounts: string[] = []
    function Probe({ id }: { id: string }) {
      useEffect(() => {
        mounts.push(id)
        return () => {
          unmounts.push(id)
        }
      }, [id])
      return <section aria-label={id}>pane</section>
    }
    const single = createArea('main', session('s1'), newId)
    const row = splitPane(single, single.focusedPaneId, 'right', session('s2'), newId)
    if (!row) throw new Error('split failed')
    const nested = splitPane(row, single.focusedPaneId, 'bottom', session('s3'), newId)
    if (!nested) throw new Error('split failed')
    const view_ = (area: typeof single) => <AreaView area={area} onSplitSizesChange={vi.fn()} renderPane={(pane) => <Probe id={pane.id} />} />

    const view = render(view_(row))
    view.rerender(view_(nested))
    expect(unmounts).toEqual([])
    expect(mounts).toEqual([single.focusedPaneId, row.focusedPaneId, nested.focusedPaneId])
    // The nested pane now sits in a column group inside the row, and still shows in the document.
    expect(screen.getByLabelText(single.focusedPaneId).closest('[data-direction="column"]')).not.toBeNull()

    const closed = closePane(nested, nested.focusedPaneId)
    if (!closed) throw new Error('close failed')
    view.rerender(view_(closed))
    expect(unmounts).toEqual([nested.focusedPaneId])
    expect(screen.queryByLabelText(nested.focusedPaneId)).toBeNull()
  })

  it('renders every pane of a split once, marking only the focused one', () => {
    const newId = ids()
    const base = createArea('main', session('s1'), newId)
    const split = splitPane(base, base.focusedPaneId, 'right', session('s2'), newId)
    if (!split) throw new Error('split failed')

    render(
      <AreaView
        area={split}
        onSplitSizesChange={vi.fn()}
        renderPane={(pane, { focused }) => (
          <section aria-label={(pane.tabs[0] as SessionTab).sessionId ?? ''} data-focused={focused ? 'true' : 'false'}>
            pane
          </section>
        )}
      />,
    )

    expect(screen.getByLabelText('s1').getAttribute('data-focused')).toBe('false')
    expect(screen.getByLabelText('s2').getAttribute('data-focused')).toBe('true')
    expect(screen.getAllByRole('separator')).toHaveLength(1)
  })

  it('in tabs mode marks the focused slot and keeps every pane mounted when switching modes', () => {
    const newId = ids()
    const mounts: string[] = []
    function Probe({ id }: { id: string }) {
      useEffect(() => {
        mounts.push(id)
      }, [id])
      return <section aria-label={id}>pane</section>
    }
    const single = createArea('main', session('s1'), newId)
    const split = splitPane(single, single.focusedPaneId, 'right', session('s2'), newId)
    if (!split) throw new Error('split failed')
    const view_ = (mode: 'split' | 'tabs') => <AreaView area={split} mode={mode} onSplitSizesChange={vi.fn()} renderPane={(pane) => <Probe id={pane.id} />} />

    const view = render(view_('split'))
    view.rerender(view_('tabs'))
    view.rerender(view_('split'))

    expect(mounts).toEqual([single.focusedPaneId, split.focusedPaneId])
    view.rerender(view_('tabs'))
    expect(view.container.querySelector('[data-area-mode="tabs"]')).not.toBeNull()
    expect([...view.container.querySelectorAll('.layout-pane-slot')].map((slot) => slot.getAttribute('data-focused'))).toEqual(['false', 'true'])
  })
})
