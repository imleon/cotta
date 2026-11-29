import { createMachineScope, createPrefixedTransport, MachineScopeProvider, memoryNavigation, type WorkbenchHost, WorkbenchHostProvider, WorkspaceShell } from '@cotta/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { type CottaDesktopBridge, LOCAL_MACHINE_ID, type LocalMachineState, localMachinePrefix } from '../shared/local-machine'
import { MachineSetup } from './machine-setup'
import '@cotta/ui/styles.css'
import './desktop.css'

declare global {
  interface Window {
    cottaDesktop: CottaDesktopBridge
  }
}

const desktop = window.cottaDesktop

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

function LocalWorkbench({ daemonUrl }: { daemonUrl: string }) {
  const host = useMemo(() => desktopHost(daemonUrl), [daemonUrl])
  const scope = useMemo(() => createMachineScope(LOCAL_MACHINE_ID, createPrefixedTransport(localMachinePrefix)), [])
  return (
    <WorkbenchHostProvider host={host}>
      <MachineScopeProvider scope={scope}>
        <main className="shell">
          <WorkspaceShell />
        </main>
      </MachineScopeProvider>
    </WorkbenchHostProvider>
  )
}

function App() {
  const [state, setState] = useState<LocalMachineState>({ phase: 'checking' })
  useEffect(() => {
    const unsubscribe = desktop.onLocalMachineState(setState)
    void desktop.localMachineState().then(setState)
    return unsubscribe
  }, [])
  // Once connected the workbench stays mounted; a later hiccup (daemon restart) is retried by the proxy.
  const [daemonUrl, setDaemonUrl] = useState<string | null>(null)
  useEffect(() => {
    if (state.phase === 'ready') setDaemonUrl(state.machine.daemonUrl)
  }, [state])
  if (daemonUrl) return <LocalWorkbench daemonUrl={daemonUrl} />
  return <MachineSetup state={state} act={(action) => void desktop.localMachineAction(action)} openExternal={(url) => void desktop.openExternal(url)} />
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
