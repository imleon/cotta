import {
  createMachineScope,
  createPrefixedTransport,
  type MachineScope,
  MachineScopeProvider,
  MachineScopesProvider,
  memoryNavigation,
  type WorkbenchHost,
  WorkbenchHostProvider,
  WorkspaceShell,
} from '@cotta/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { type CottaDesktopBridge, LOCAL_MACHINE_ID, type MachineSummary, machinePrefix } from '../shared/machines'
import { AddSshMachine, MachineSetup } from './machine-setup'
import '@cotta/ui/styles.css'
import './desktop.css'

declare global {
  interface Window {
    cottaDesktop: CottaDesktopBridge
  }
}

const desktop = window.cottaDesktop
const ADD_MACHINE = 'add'
const SELECTED_KEY = 'cotta.desktop.machine'

/** The Desktop host: its own history (no page URL), the window title, share pages opened in the browser, no terminal yet. */
function desktopHost(daemonUrl: string): WorkbenchHost {
  const shareUrl = (token: string) => `${daemonUrl}/share/${token}`
  return {
    navigation: memoryNavigation('/'),
    setTitle(title) {
      document.title = title
    },
    setStatusIcon() {},
    shareUrl,
    openShare: async (token) => desktop.openExternal(shareUrl(await token)),
    origin: null,
    terminal: false,
  }
}

function Workbench({ machine, daemonUrl, scope, scopes }: { machine: MachineSummary; daemonUrl: string; scope: MachineScope; scopes: readonly MachineScope[] }) {
  const host = useMemo(() => desktopHost(daemonUrl), [daemonUrl])
  const state = machine.state
  return (
    <WorkbenchHostProvider host={host}>
      <MachineScopesProvider scopes={scopes}>
        <MachineScopeProvider scope={scope}>
          <main className="shell">
            {state.phase === 'reconnecting' || state.phase === 'error' ? (
              <div className="desktop-connection-banner" role="status">
                <span>{state.phase === 'reconnecting' ? `${machine.label} is disconnected; reconnecting…` : state.message}</span>
                <button type="button" onClick={() => void desktop.machineAction(machine.id, 'retry')}>
                  Retry now
                </button>
              </div>
            ) : null}
            <WorkspaceShell />
          </main>
        </MachineScopeProvider>
      </MachineScopesProvider>
    </WorkbenchHostProvider>
  )
}

function readSelected(): string {
  try {
    return localStorage.getItem(SELECTED_KEY) ?? LOCAL_MACHINE_ID
  } catch {
    return LOCAL_MACHINE_ID
  }
}

function App() {
  const [machines, setMachines] = useState<MachineSummary[]>([])
  const [selected, setSelected] = useState(readSelected)
  useEffect(() => {
    const unsubscribe = desktop.onMachines(setMachines)
    void desktop.machines().then(setMachines)
    return unsubscribe
  }, [])
  useEffect(() => {
    try {
      if (selected !== ADD_MACHINE) localStorage.setItem(SELECTED_KEY, selected)
    } catch {}
  }, [selected])
  // Once a machine has connected its workbench stays up; a later hiccup shows as a banner while it reconnects.
  const [daemonUrls, setDaemonUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    setDaemonUrls((urls) => {
      let next = urls
      for (const machine of machines) {
        if (machine.state.phase === 'ready' && urls[machine.id] !== machine.state.machine.daemonUrl) next = { ...next, [machine.id]: machine.state.machine.daemonUrl }
      }
      // A removed machine's workbench goes with it.
      for (const id of Object.keys(next)) if (!machines.some((machine) => machine.id === id)) next = Object.fromEntries(Object.entries(next).filter(([key]) => key !== id))
      return next
    })
  }, [machines])

  // One scope (API and query cache) per machine that has connected, kept for the app's life: a pane of any machine,
  // not only the selected one, reaches its own daemon, and switching back finds the cache warm.
  const scopeCache = useRef(new Map<string, MachineScope>())
  const scopes = useMemo(() => {
    const cache = scopeCache.current
    for (const id of cache.keys()) if (!(id in daemonUrls)) cache.delete(id)
    return Object.keys(daemonUrls).map((id) => {
      let scope = cache.get(id)
      if (!scope) {
        scope = createMachineScope(id, createPrefixedTransport(machinePrefix(id)))
        cache.set(id, scope)
      }
      return scope
    })
  }, [daemonUrls])

  const current = machines.find((machine) => machine.id === selected) ?? (selected === ADD_MACHINE ? null : machines[0])
  const daemonUrl = current ? daemonUrls[current.id] : undefined
  const currentScope = current ? scopes.find((scope) => scope.machineId === current.id) : undefined
  return (
    <div className="desktop-frame">
      <MachineRail machines={machines} selected={current?.id ?? selected} select={setSelected} />
      <div className="desktop-content">
        {current && daemonUrl && currentScope ? (
          <Workbench key={current.id} machine={current} daemonUrl={daemonUrl} scope={currentScope} scopes={scopes} />
        ) : current ? (
          <MachineSetup
            machine={current}
            act={(action) => void desktop.machineAction(current.id, action)}
            remove={() => {
              void desktop.removeMachine(current.id)
              setSelected(LOCAL_MACHINE_ID)
            }}
            openExternal={(url) => void desktop.openExternal(url)}
          />
        ) : (
          <AddSshMachine
            add={async (destination) => {
              const result = await desktop.addSshMachine(destination)
              if ('id' in result) setSelected(result.id)
              return result
            }}
          />
        )}
      </div>
    </div>
  )
}

function statusOf(machine: MachineSummary): 'online' | 'connecting' | 'offline' | 'attention' {
  switch (machine.state.phase) {
    case 'ready':
      return 'online'
    case 'checking':
    case 'installing':
    case 'starting':
    case 'pairing':
    case 'registering':
      return 'connecting'
    case 'reconnecting':
    case 'error':
      return 'offline'
    default:
      return 'attention'
  }
}

/** One button per machine (this Mac first), and adding an SSH machine. Stage 4 step 5 folds this into the sidebar tree. */
function MachineRail({ machines, selected, select }: { machines: MachineSummary[]; selected: string; select: (id: string) => void }) {
  return (
    <nav className="desktop-rail" aria-label="Machines">
      {machines.map((machine) => (
        <button
          key={machine.id}
          type="button"
          className="desktop-rail-machine"
          aria-current={machine.id === selected ? 'true' : undefined}
          title={`${machine.label} (${statusOf(machine)})`}
          onClick={() => select(machine.id)}
        >
          <span aria-hidden="true">
            {machine.kind === 'local'
              ? '⌂'
              : (
                  machine.label
                    .replace(/^ssh:\/\//, '')
                    .split('@')
                    .at(-1)?.[0] ?? '?'
                ).toUpperCase()}
          </span>
          <span className={`desktop-rail-status ${statusOf(machine)}`} />
          <span className="sr-only">
            {machine.label}, {statusOf(machine)}
          </span>
        </button>
      ))}
      <button type="button" className="desktop-rail-machine add" aria-current={selected === ADD_MACHINE ? 'true' : undefined} title="Add an SSH machine" onClick={() => select(ADD_MACHINE)}>
        <span aria-hidden="true">+</span>
        <span className="sr-only">Add an SSH machine</span>
      </button>
    </nav>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
