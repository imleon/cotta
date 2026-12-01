import { type ReactNode, useEffect, useRef, useState } from 'react'
import { type MachineScope, MachineScopeProvider, useMachineDirectory } from '../client/machine-scope'
import { AreaView } from '../layout/area-view'
import { AREA_MAX_PANES, type Area, activateTab, focusPane, type LayoutTab, mergePane, moveTabToSplit, paneCount, panes, setSplitSizes } from '../layout/layout-model'
import { HostSlot, StablePortals, useStableHosts } from '../layout/stable-host'
import { ExplorerPanel, type ProjectFileTabs } from './project-files'
import { TerminalPanel, terminalTitle } from './terminal-panel'

/** The focused session's project, on the machine `scope` reaches; view tools (Files, Changes) follow it. */
export type ToolsProjectContext = { scope: MachineScope | null; projectId: string | null; projectName?: string; currentCwd: string | null }

export const TOOLS_TAB_LABEL: Record<LayoutTab['kind'], string> = { session: 'Session', files: 'Files', changes: 'Changes', terminal: 'Terminal' }

/** Icons for the tools bar the area shrinks to on narrow screens. */
export function ToolsTabIcon({ kind }: { kind: LayoutTab['kind'] }) {
  switch (kind) {
    case 'files':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
        </svg>
      )
    case 'changes':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <path d="M5 2.5v6M2 5.5h6M2.5 12.5h6M10 3.5l3.5 3.5L10 10.5" />
        </svg>
      )
    case 'terminal':
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
          <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
          <path d="M4.5 6.5 6.5 8l-2 1.5M8 10h3" />
        </svg>
      )
    default:
      return null
  }
}

/**
 * A tools pane. Tab bodies render through stable hosts (so a tab moved to another pane keeps its state and terminal
 * connection), which means their React events do not pass through this element; focus follows a native listener.
 */
function ToolsPaneFrame({ focused, onFocus, children }: { focused: boolean; onFocus: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement | null>(null)
  const onFocusRef = useRef(onFocus)
  onFocusRef.current = onFocus
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const listener = () => onFocusRef.current()
    element.addEventListener('pointerdown', listener, true)
    return () => element.removeEventListener('pointerdown', listener, true)
  }, [])
  return (
    <section ref={ref} className="tools-pane" data-focused={focused ? 'true' : 'false'}>
      {children}
    </section>
  )
}

/**
 * The tools area: tool tabs in panes of the shared layout engine. View tools follow the main area's focused project;
 * instance tools keep the target they were opened with. Every tab stays mounted while the area exists (inactive ones
 * are hidden and pause their subscriptions), so switching tabs or collapsing the area never drops a terminal session.
 */
export function ToolsArea({
  area,
  onAreaChange,
  visible,
  project,
  onTerminalConnectedChange,
  onTerminalIdChange,
  onCloseTab,
}: {
  area: Area
  /** `null` when the last tab was closed. */
  onAreaChange: (area: Area | null) => void
  visible: boolean
  project: ToolsProjectContext
  onTerminalConnectedChange: (connected: boolean) => void
  /** A terminal tab started (or lost) its shell; applied to the latest layout, as it arrives after other changes. */
  onTerminalIdChange: (tabId: string, terminalId: string | null) => void
  /** Closes a tab in the latest layout. */
  onCloseTab: (tabId: string) => void
}) {
  const { machines } = useMachineDirectory()
  const machineLabel = (machineId: string) => (machines.length > 1 ? (machines.find((machine) => machine.id === machineId)?.label ?? machineId) : null)
  const tabLabel = (tab: LayoutTab) => (tab.kind === 'terminal' ? terminalTitle(tab.cwd, machineLabel(tab.machineId)) : TOOLS_TAB_LABEL[tab.kind])
  // Open-file tabs per project, shared by the Files and Changes views.
  const [openFiles, setOpenFiles] = useState<ProjectFileTabs>({})
  const hosts = useStableHosts()
  const split = paneCount(area) > 1
  const canSplit = paneCount(area) < AREA_MAX_PANES.tools

  function renderTab(tab: LayoutTab, active: boolean) {
    const shown = visible && active
    switch (tab.kind) {
      case 'files':
      case 'changes':
        // Keyed by machine: their queries are bound to the cache they first rendered with.
        return project.scope ? (
          <MachineScopeProvider key={project.scope.machineId} scope={project.scope}>
            <ExplorerPanel
              projectId={project.projectId}
              projectName={project.projectName}
              currentCwd={project.currentCwd}
              openFiles={openFiles}
              onOpenFilesChange={setOpenFiles}
              previewWidth={null}
              onPreviewLayoutChange={() => {}}
              onFilesLayoutChange={() => {}}
              section={tab.kind}
              active={shown}
            />
          </MachineScopeProvider>
        ) : null
      case 'terminal':
        return (
          <TerminalPanel
            className="terminal-panel"
            open={shown}
            machineId={tab.machineId}
            cwd={tab.cwd}
            terminalId={tab.terminalId ?? null}
            title={tabLabel(tab)}
            onTerminalId={(terminalId) => onTerminalIdChange(tab.id, terminalId)}
            onClose={() => onCloseTab(tab.id)}
            onConnectedChange={onTerminalConnectedChange}
          />
        )
      default:
        return null
    }
  }

  return (
    <>
      <AreaView
        area={area}
        minPaneSize={160}
        onSplitSizesChange={(splitId, sizes) => onAreaChange(setSplitSizes(area, splitId, sizes))}
        renderPane={(pane, { focused }) => (
          <ToolsPaneFrame focused={focused} onFocus={() => onAreaChange(focusPane(area, pane.id))}>
            <div className="tools-tabbar">
              <div className="tools-tabs" role="tablist" aria-label="Tools">
                {pane.tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    className="tools-tab"
                    aria-selected={tab.id === pane.activeTabId}
                    aria-controls={`tools-tab-${tab.id}`}
                    onClick={() => onAreaChange(activateTab(area, pane.id, tab.id))}
                  >
                    {tabLabel(tab)}
                  </button>
                ))}
              </div>
              {canSplit && pane.tabs.length > 1 ? (
                <button
                  type="button"
                  className="tools-pane-action"
                  aria-label="Move tab to a pane below"
                  title="Move tab to a pane below"
                  onClick={() => onAreaChange(moveTabToSplit(area, pane.id, pane.activeTabId, 'bottom') ?? area)}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
                    <path d="M2.5 8h11" />
                  </svg>
                </button>
              ) : null}
              {split ? (
                <button type="button" className="tools-pane-action" aria-label="Merge pane" title="Merge pane into its neighbour" onClick={() => onAreaChange(mergePane(area, pane.id) ?? area)}>
                  ×
                </button>
              ) : null}
            </div>
            {pane.tabs.map((tab) => (
              <HostSlot key={tab.id} hosts={hosts} id={tab.id} className="tools-tab-body" hidden={tab.id !== pane.activeTabId} />
            ))}
          </ToolsPaneFrame>
        )}
      />
      <StablePortals
        hosts={hosts}
        items={panes(area.root).flatMap((pane) =>
          pane.tabs.map((tab) => ({
            id: tab.id,
            content: (
              <div id={`tools-tab-${tab.id}`} role="tabpanel" className="tools-tab-content">
                {renderTab(tab, tab.id === pane.activeTabId)}
              </div>
            ),
          })),
        )}
      />
    </>
  )
}
