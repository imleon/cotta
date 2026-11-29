import type { LayoutNode } from '../layout/layout-model'
import { APP_LAYOUT_GAP, APP_SIDEBAR_MIN_WIDTH } from './app-layout'

/** Narrowest session pane that still reads and types. */
export const MAIN_AREA_MIN_WIDTH = 320
/** Narrowest tools area. */
export const TOOLS_AREA_MIN_WIDTH = 280
export const PANEL_RESIZE_HANDLE_SIZE = 9
/** The tools icon bar the tools area shrinks to when it cannot dock. */
export const TOOLS_RAIL_WIDTH = 44

/** Width the main area's pane tree needs: side-by-side panes add up, stacked panes take the widest. */
export function mainAreaMinWidth(node: LayoutNode, paneMinWidth = MAIN_AREA_MIN_WIDTH): number {
  if (node.type === 'pane') return paneMinWidth
  const widths = node.children.map((child) => mainAreaMinWidth(child, paneMinWidth))
  return node.direction === 'row' ? widths.reduce((sum, width) => sum + width, 0) + PANEL_RESIZE_HANDLE_SIZE * (widths.length - 1) : Math.max(...widths)
}

/** `docked`: the tools area sits beside the main area (or is closed). `rail`: it shrinks to an icon bar and opens as an overlay. */
export type ToolsMode = 'docked' | 'rail'
/** `split`: every main pane shows. `tabs`: one pane shows; the others stay mounted behind tabs. */
export type MainMode = 'split' | 'tabs'

type AppsLayoutInput = {
  shellWidth: number
  requestedSidebarWidth: number
  toolsOpen: boolean
  /** What the main area's panes need side by side; one pane by default. */
  mainMinWidth?: number
  minimumAppsWidth?: number
}

/**
 * Width arbitration for the shell, with one line of give (stage 3, S2): the Sidebar collapses first; then an open tools
 * area shrinks to an icon bar; then the main area shows one pane at a time. Nothing closes along the way.
 */
export function appsLayout(input: AppsLayoutInput): { sidebarWidth: number; appsWidth: number; toolsMode: ToolsMode; mainMode: MainMode } {
  const requestedSidebarWidth = Math.max(APP_SIDEBAR_MIN_WIDTH, input.requestedSidebarWidth)
  const mainMin = input.mainMinWidth ?? MAIN_AREA_MIN_WIDTH
  const docked = input.minimumAppsWidth ?? (input.toolsOpen ? mainMin + PANEL_RESIZE_HANDLE_SIZE + TOOLS_AREA_MIN_WIDTH : mainMin)
  const available = (sidebarWidth: number) => input.shellWidth - sidebarWidth - APP_LAYOUT_GAP
  const result = (sidebarWidth: number, toolsMode: ToolsMode, mainMode: MainMode) => ({ sidebarWidth, appsWidth: Math.max(0, available(sidebarWidth)), toolsMode, mainMode })

  // Before the shell is measured nothing degrades, so the first frame does not flash the narrow layout.
  if (input.shellWidth <= 0 || available(requestedSidebarWidth) >= docked) return result(requestedSidebarWidth, 'docked', 'split')
  const width = available(APP_SIDEBAR_MIN_WIDTH)
  if (width >= docked || input.minimumAppsWidth !== undefined) return result(APP_SIDEBAR_MIN_WIDTH, 'docked', 'split')
  const toolsMode: ToolsMode = input.toolsOpen ? 'rail' : 'docked'
  const rail = toolsMode === 'rail' ? TOOLS_RAIL_WIDTH : 0
  return result(APP_SIDEBAR_MIN_WIDTH, toolsMode, width - rail >= mainMin ? 'split' : 'tabs')
}
