// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CottaApi } from '../api'
import { type Area, addTab, createArea, focusedPane, paneCount, panes } from '../layout/layout-model'
import { ToolsArea } from './tools-area'

vi.mock('./project-files', () => ({
  ExplorerPanel: (props: { section: string; active: boolean; projectId: string | null }) => (
    <output aria-label={`explorer ${props.section}`} data-active={String(props.active)} data-project={props.projectId ?? ''} />
  ),
}))
const terminalLife = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))
vi.mock('./terminal-panel', () => ({
  TerminalPanel: (props: { open: boolean; onClose: () => void }) => {
    useEffect(() => {
      terminalLife.mounts += 1
      return () => {
        terminalLife.unmounts += 1
      }
    }, [])
    return (
      <button type="button" aria-label="terminal" data-open={String(props.open)} onClick={props.onClose}>
        terminal
      </button>
    )
  },
  terminalTitle: (cwd: string | null) => cwd ?? '~',
}))
const scope = { machineId: 'm1', api: {} as CottaApi }

afterEach(cleanup)

function ids() {
  let next = 0
  return () => `n${++next}`
}

function toolsArea(): Area {
  const newId = ids()
  const files = createArea('tools', { kind: 'files', id: 'files' }, newId)
  const changes = addTab(files, files.focusedPaneId, { kind: 'changes', id: 'changes' }) ?? files
  return addTab(changes, changes.focusedPaneId, { kind: 'terminal', id: 'term', machineId: 'm1', cwd: null }) ?? changes
}

const onCloseTab = vi.fn()

function renderTools(area: Area, visible = true) {
  const onAreaChange = vi.fn()
  const view = render(
    <ToolsArea
      area={area}
      onAreaChange={onAreaChange}
      visible={visible}
      project={{ scope, projectId: 'p1', currentCwd: null }}
      onTerminalConnectedChange={vi.fn()}
      onTerminalIdChange={vi.fn()}
      onCloseTab={onCloseTab}
    />,
  )
  return { onAreaChange, onCloseTab, view }
}

describe('ToolsArea', () => {
  it('keeps every tab mounted and marks only the active one as live', () => {
    renderTools(toolsArea())

    // A terminal tab is named after its directory (and its machine, when there are several).
    expect(screen.getByRole('tab', { name: '~' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('button', { name: 'terminal', hidden: true }).getAttribute('data-open')).toBe('true')
    // Hidden tabs stay mounted (their state survives) but pause their subscriptions.
    expect(screen.getByLabelText('explorer files', { selector: 'output' }).getAttribute('data-active')).toBe('false')
    expect(screen.getByLabelText('explorer changes', { selector: 'output' }).getAttribute('data-project')).toBe('p1')
  })

  it('pauses every tab while the area is collapsed', () => {
    renderTools(toolsArea(), false)
    expect(screen.getByRole('button', { name: 'terminal', hidden: true }).getAttribute('data-open')).toBe('false')
  })

  it('activates a tab on click and closes the terminal tab from its own close control', () => {
    const area = toolsArea()
    const { onAreaChange } = renderTools(area)

    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
    expect(focusedPane(onAreaChange.mock.calls.at(-1)?.[0] as Area).activeTabId).toBe('changes')

    fireEvent.click(screen.getByRole('button', { name: 'terminal', hidden: true }))
    expect(onCloseTab).toHaveBeenCalledWith('term')
  })

  it('moves the terminal into its own pane and back without reconnecting it', () => {
    terminalLife.mounts = 0
    terminalLife.unmounts = 0
    let area = toolsArea()
    const onAreaChange = vi.fn((next: Area | null) => {
      if (next) area = next
    })
    const tools = () => (
      <ToolsArea
        area={area}
        onAreaChange={onAreaChange}
        visible
        project={{ scope, projectId: 'p1', currentCwd: null }}
        onTerminalConnectedChange={vi.fn()}
        onTerminalIdChange={vi.fn()}
        onCloseTab={onCloseTab}
      />
    )
    const view = render(tools())

    fireEvent.click(screen.getByRole('button', { name: 'Move tab to a pane below' }))
    view.rerender(tools())
    expect(panes(area.root).map((pane) => pane.tabs.map((tab) => tab.kind))).toEqual([['files', 'changes'], ['terminal']])
    // Files is active again in the first pane, and the terminal shows in the second.
    expect(screen.getByRole('button', { name: 'terminal' }).getAttribute('data-open')).toBe('true')

    fireEvent.click(screen.getAllByRole('button', { name: 'Merge pane' })[1] as HTMLElement)
    view.rerender(tools())
    expect(paneCount(area)).toBe(1)
    expect(terminalLife).toEqual({ mounts: 1, unmounts: 0 })
  })

  it('retargets Files and Changes when the focused project changes, but leaves the terminal alone', () => {
    terminalLife.mounts = 0
    terminalLife.unmounts = 0
    const area = toolsArea()
    const tools = (projectId: string) => (
      <ToolsArea area={area} onAreaChange={vi.fn()} visible project={{ scope, projectId, currentCwd: null }} onTerminalConnectedChange={vi.fn()} onTerminalIdChange={vi.fn()} onCloseTab={vi.fn()} />
    )
    const view = render(tools('p1'))
    view.rerender(tools('p2'))

    expect(screen.getByLabelText('explorer files', { selector: 'output' }).getAttribute('data-project')).toBe('p2')
    expect(screen.getByLabelText('explorer changes', { selector: 'output' }).getAttribute('data-project')).toBe('p2')
    expect(terminalLife).toEqual({ mounts: 1, unmounts: 0 })
  })
})
