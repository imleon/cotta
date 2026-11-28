import { describe, expect, it } from 'vitest'
import { createArea, type SessionTab, splitPane } from '../layout/layout-model'
import { APP_SIDEBAR_MIN_WIDTH } from './app-layout'
import { appsLayout, MAIN_AREA_MIN_WIDTH, mainAreaMinWidth, PANEL_RESIZE_HANDLE_SIZE, TOOLS_AREA_MIN_WIDTH, TOOLS_RAIL_WIDTH } from './apps-layout'

describe('appsLayout', () => {
  it('keeps the requested Sidebar when the main and tools areas fit', () => {
    expect(appsLayout({ shellWidth: 1416, requestedSidebarWidth: 216, toolsOpen: true })).toEqual({ sidebarWidth: 216, appsWidth: 1188, toolsMode: 'docked', mainMode: 'split' })
  })

  it('collapses the Sidebar first when the open tools area would not fit beside the main area', () => {
    const tight = 216 + 12 + MAIN_AREA_MIN_WIDTH + PANEL_RESIZE_HANDLE_SIZE + TOOLS_AREA_MIN_WIDTH - 1
    expect(appsLayout({ shellWidth: tight, requestedSidebarWidth: 216, toolsOpen: true }).sidebarWidth).toBe(APP_SIDEBAR_MIN_WIDTH)
    expect(appsLayout({ shellWidth: tight, requestedSidebarWidth: 216, toolsOpen: false }).sidebarWidth).toBe(216)
  })

  it('does not reserve workspace width for a route view', () => {
    expect(appsLayout({ shellWidth: 300, requestedSidebarWidth: 216, toolsOpen: false, minimumAppsWidth: 0 })).toMatchObject({ sidebarWidth: 216, appsWidth: 72 })
  })

  it('then shrinks an open tools area to its icon bar, then shows the main area one pane at a time', () => {
    const twoPanes = 2 * MAIN_AREA_MIN_WIDTH + PANEL_RESIZE_HANDLE_SIZE
    const collapsedSidebar = APP_SIDEBAR_MIN_WIDTH + 12
    const dockedEdge = collapsedSidebar + twoPanes + PANEL_RESIZE_HANDLE_SIZE + TOOLS_AREA_MIN_WIDTH
    const at = (shellWidth: number, toolsOpen = true) => appsLayout({ shellWidth, requestedSidebarWidth: 216, toolsOpen, mainMinWidth: twoPanes })
    expect(at(dockedEdge)).toMatchObject({ sidebarWidth: APP_SIDEBAR_MIN_WIDTH, toolsMode: 'docked', mainMode: 'split' })
    expect(at(dockedEdge - 1)).toMatchObject({ toolsMode: 'rail', mainMode: 'split' })
    expect(at(collapsedSidebar + twoPanes + TOOLS_RAIL_WIDTH)).toMatchObject({ toolsMode: 'rail', mainMode: 'split' })
    expect(at(collapsedSidebar + twoPanes + TOOLS_RAIL_WIDTH - 1)).toMatchObject({ toolsMode: 'rail', mainMode: 'tabs' })
    // Closed tools take no width, so only the panes decide.
    expect(at(collapsedSidebar + twoPanes, false)).toMatchObject({ toolsMode: 'docked', mainMode: 'split' })
    expect(at(collapsedSidebar + twoPanes - 1, false)).toMatchObject({ toolsMode: 'docked', mainMode: 'tabs' })
  })

  it('does not degrade before the shell is measured', () => {
    expect(appsLayout({ shellWidth: 0, requestedSidebarWidth: 216, toolsOpen: true })).toMatchObject({ sidebarWidth: 216, toolsMode: 'docked', mainMode: 'split' })
  })

  it('sums side-by-side panes and takes the widest of stacked ones', () => {
    let next = 0
    const newId = () => `n${++next}`
    const tab = (sessionId: string): SessionTab => ({ kind: 'session', id: sessionId, machineId: 'm', projectId: 'p', sessionId })
    const one = createArea('main', tab('a'), newId)
    const row = splitPane(one, one.focusedPaneId, 'right', tab('b'), newId)
    const nested = row && splitPane(row, row.focusedPaneId, 'bottom', tab('c'), newId)
    if (!row || !nested) throw new Error('split failed')
    expect(mainAreaMinWidth(one.root)).toBe(MAIN_AREA_MIN_WIDTH)
    expect(mainAreaMinWidth(row.root)).toBe(2 * MAIN_AREA_MIN_WIDTH + PANEL_RESIZE_HANDLE_SIZE)
    expect(mainAreaMinWidth(nested.root)).toBe(2 * MAIN_AREA_MIN_WIDTH + PANEL_RESIZE_HANDLE_SIZE)
  })
})
