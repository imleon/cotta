import {
  createMachineScope,
  createPrefixedTransport,
  type MachineDirectory,
  MachineDirectoryProvider,
  type MachineScope,
  MachineScopeProvider,
  type MachineStatus,
  memoryNavigation,
  type WorkbenchHost,
  WorkbenchHostProvider,
  WorkspaceShell,
} from '@cotta/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { LOCAL_MACHINE_ID, type MachineSummary, machinePrefix } from '../shared/machines'
import { AddMachine, MachineSetup, sshHost } from './machine-setup'
import { withRelayedSockets } from './machine-socket'
import '@cotta/ui/styles.css'
import './desktop.css'

const desktop = window.cottaDesktop
const ADD_MACHINE = 'add'

/** The Desktop host: its own history (no page URL), the window title, terminals. */
function desktopHost(machineVersion: string | undefined, checkMachineVersion: () => void): WorkbenchHost {
  return {
    navigation: memoryNavigation('/'),
    setTitle(title) {
      document.title = title
    },
    setStatusIcon() {},
    tagline: null,
    machineVersion,
    checkMachineVersion,
    account: {
      state: () => desktop.cloudAccount(),
      subscribe: (listener) => desktop.onCloudAccount(listener),
      signIn: () => desktop.cloudSignIn(),
      cancelSignIn: () => desktop.cancelCloudSignIn(),
      signOut: () => desktop.cloudSignOut(),
      preferences: () => desktop.cloudPreferences(),
      savePreferences: (preferences) => desktop.saveCloudPreferences(preferences),
    },
    terminal: true,
  }
}

/** A workbench for every machine: one sidebar section per connected machine, panes of any of them side by side. */
function Workbench({ primary, directory, banners }: { primary: MachineScope; directory: MachineDirectory; banners: MachineSummary[] }) {
  const [machineVersion, setMachineVersion] = useState<string>()
  // The newest release: on start, every ten minutes, and afresh whenever Settings opens.
  const checkMachineVersion = useCallback(() => void desktop.machineVersion(true).then(setMachineVersion), [])
  useEffect(() => {
    const check = () => void desktop.machineVersion().then(setMachineVersion)
    check()
    const timer = setInterval(check, 10 * 60 * 1000)
    return () => clearInterval(timer)
  }, [])
  const host = useMemo(() => desktopHost(machineVersion, checkMachineVersion), [machineVersion, checkMachineVersion])
  const newerApp = useNewerApp()
  return (
    <WorkbenchHostProvider host={host}>
      <MachineDirectoryProvider directory={directory}>
        <MachineScopeProvider scope={primary}>
          <main className="shell">
            <div className="desktop-banners">
              {banners.map((machine) => (
                <div key={machine.id} className="desktop-connection-banner" role="status">
                  <span>{machine.state.phase === 'error' ? `${machine.label}: ${machine.state.message}` : `${machine.label} is disconnected; reconnecting…`}</span>
                  <button type="button" onClick={() => void desktop.machineAction(machine.id, 'retry')}>
                    Retry now
                  </button>
                </div>
              ))}
              {newerApp.offer ? (
                <div className="desktop-connection-banner" role="status">
                  <span>Cotta {newerApp.offer.version} is available.</span>
                  <button type="button" onClick={() => newerApp.offer && void desktop.openExternal(newerApp.offer.url)}>
                    Download
                  </button>
                  <button type="button" aria-label="Dismiss" onClick={newerApp.dismiss}>
                    ×
                  </button>
                </div>
              ) : null}
            </div>
            <WorkspaceShell />
          </main>
        </MachineScopeProvider>
      </MachineDirectoryProvider>
    </WorkbenchHostProvider>
  )
}

const DISMISSED_APP_KEY = 'cotta.dismissedAppVersion'

/** A newer app to download, checked on start and every ten minutes; dismissing hides that version (this window's storage). */
function useNewerApp(): { offer: { version: string; url: string } | null; dismiss: () => void } {
  const [offer, setOffer] = useState<{ version: string; url: string } | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return localStorage.getItem(DISMISSED_APP_KEY)
    } catch {
      return null
    }
  })
  useEffect(() => {
    const check = () => void desktop.newerApp().then(setOffer)
    check()
    const timer = setInterval(check, 10 * 60 * 1000)
    return () => clearInterval(timer)
  }, [])
  return {
    offer: offer && offer.version !== dismissed ? offer : null,
    dismiss: () => {
      if (!offer) return
      setDismissed(offer.version)
      try {
        localStorage.setItem(DISMISSED_APP_KEY, offer.version)
      } catch {}
    },
  }
}

function App() {
  const [machines, setMachines] = useState<MachineSummary[]>([])
  useEffect(() => {
    const unsubscribe = desktop.onMachines(setMachines)
    void desktop.machines().then(setMachines)
    return unsubscribe
  }, [])
  // Once a machine has connected it keeps its workbench section; a later hiccup shows as a banner while it reconnects.
  const [daemonUrls, setDaemonUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    setDaemonUrls((urls) => {
      let next = urls
      for (const machine of machines) {
        if (machine.state.phase === 'ready' && urls[machine.id] !== machine.state.machine.daemonUrl) next = { ...next, [machine.id]: machine.state.machine.daemonUrl }
      }
      // A removed machine's section goes with it.
      for (const id of Object.keys(next)) if (!machines.some((machine) => machine.id === id)) next = Object.fromEntries(Object.entries(next).filter(([key]) => key !== id))
      return next
    })
  }, [machines])

  // One scope (API and query cache) per machine that has connected, kept for the app's life, so every section and pane
  // reaches its own daemon and a machine that reconnects finds its cache warm.
  const scopeCache = useRef(new Map<string, MachineScope>())
  const scopes = useMemo(() => {
    const cache = scopeCache.current
    for (const id of cache.keys()) if (!(id in daemonUrls)) cache.delete(id)
    for (const id of Object.keys(daemonUrls)) if (!cache.has(id)) cache.set(id, createMachineScope(id, withRelayedSockets(createPrefixedTransport(machinePrefix(id)), id, desktop.openMachineSocket)))
    return new Map(cache)
  }, [daemonUrls])

  // The workbench's own machine (account, settings, share links): this Mac when it has connected, else the first that
  // has. It changes only when that machine goes away, since the workbench's own queries are bound to its cache.
  const [primaryId, setPrimaryId] = useState<string | null>(null)
  useEffect(() => {
    if (primaryId && scopes.has(primaryId)) return
    const next = scopes.has(LOCAL_MACHINE_ID) ? LOCAL_MACHINE_ID : ([...scopes.keys()][0] ?? null)
    if (next !== primaryId) setPrimaryId(next)
  }, [primaryId, scopes])

  // A machine opened from the sidebar (its setup or connection state), or adding one.
  const [opened, setOpened] = useState<string | null>(null)
  // A machine that connects while its setup is open goes to the workbench: its projects are in its sidebar section.
  // One opened while already connected (its details) stays open.
  const openedReady = machines.some((machine) => machine.id === opened && machine.state.phase === 'ready')
  const openedWasReady = useRef<{ id: string | null; ready: boolean }>({ id: null, ready: false })
  useEffect(() => {
    const previous = openedWasReady.current
    openedWasReady.current = { id: opened, ready: openedReady }
    if (openedReady && previous.id === opened && !previous.ready) setOpened(null)
  }, [opened, openedReady])
  const directory = useMemo<MachineDirectory>(
    () => ({
      machines: machines.map((machine) => ({ id: machine.id, label: machineLabel(machine), detail: machine.address, status: statusOf(machine), scope: scopes.get(machine.id) ?? null })),
      onOpenMachine: setOpened,
      onAddMachine: () => setOpened(ADD_MACHINE),
    }),
    [machines, scopes],
  )

  const primary = primaryId ? scopes.get(primaryId) : undefined
  const primaryUrl = primaryId ? daemonUrls[primaryId] : undefined
  const openedMachine = opened && opened !== ADD_MACHINE ? machines.find((machine) => machine.id === opened) : undefined
  // Over the workbench, Escape closes the overlay too.
  useEffect(() => {
    if (!opened) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpened(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [opened])
  const setup = (machine: MachineSummary, overlay = false) => (
    <MachineSetup
      machine={machine}
      done={overlay ? () => setOpened(null) : undefined}
      pair={
        machine.state.phase === 'unpaired' && machine.state.address
          ? async () => {
              const result = await desktop.addDirectMachine(machine.state.phase === 'unpaired' ? (machine.state.address ?? '') : '')
              if ('id' in result) setOpened(result.id)
            }
          : undefined
      }
      addMachine={() => setOpened(ADD_MACHINE)}
      act={(action) => void desktop.machineAction(machine.id, action)}
      remove={() => {
        void desktop.removeMachine(machine.id)
        setOpened(null)
      }}
      openExternal={(url) => void desktop.openExternal(url)}
      connectWithoutSsh={
        machine.kind === 'ssh'
          ? async () => {
              const result = await desktop.addDirectMachine(sshHost(machine.label))
              if (!('id' in result)) return
              void desktop.removeMachine(machine.id)
              setOpened(result.id)
            }
          : undefined
      }
    />
  )
  const add = (
    <AddMachine
      addSsh={async (destination) => {
        const result = await desktop.addSshMachine(destination)
        if ('id' in result) setOpened(result.id)
        return result
      }}
      addDirect={async (address) => {
        const result = await desktop.addDirectMachine(address)
        if ('id' in result) setOpened(result.id)
        return result
      }}
    />
  )
  // Before any machine has connected there is no workbench: this Mac's setup (or the first machine's) fills the window.
  if (!primary || !primaryId || !primaryUrl) {
    const first = machines.find((machine) => machine.kind === 'local') ?? machines[0]
    if (opened === ADD_MACHINE) return add
    return openedMachine ? setup(openedMachine) : first ? setup(first) : add
  }
  const banners = machines.filter((machine) => scopes.has(machine.id) && (machine.state.phase === 'reconnecting' || machine.state.phase === 'error'))
  return (
    <>
      <Workbench key={primaryId} primary={primary} directory={directory} banners={banners} />
      {opened && (opened === ADD_MACHINE || openedMachine) ? (
        <div
          className="desktop-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={opened === ADD_MACHINE ? 'Add a machine' : (openedMachine?.label ?? 'Machine')}
          // A click on the backdrop (outside the card) closes it.
          onMouseDown={(event) => {
            if ((event.target as HTMLElement).classList.contains('desktop-setup')) setOpened(null)
          }}
        >
          <button type="button" className="desktop-overlay-close" onClick={() => setOpened(null)} aria-label="Close">
            ×
          </button>
          {opened === ADD_MACHINE ? add : openedMachine ? setup(openedMachine, true) : null}
        </div>
      ) : null}
    </>
  )
}

function machineLabel(machine: MachineSummary): string {
  return machine.kind === 'local' ? 'This Mac' : machine.label.replace(/^ssh:\/\//, '')
}

function statusOf(machine: MachineSummary): MachineStatus {
  switch (machine.state.phase) {
    case 'ready':
      return 'online'
    case 'checking':
    case 'installing':
    case 'updating':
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

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
