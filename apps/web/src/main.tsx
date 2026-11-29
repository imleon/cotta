import { AccessRequired, AnonTurnDetail, AnonTurnShare, useMachineApi, WorkspaceShell } from '@cotta/ui'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@cotta/ui/styles.css'

// The Web host: the shared workbench on the page URL (the browser host is the default), behind the daemon's login.

function AuthenticatedApp() {
  const api = useMachineApi()
  const authSession = useQuery({ queryKey: ['auth-session'], queryFn: api.fetchAuthSession, retry: false })
  const session = authSession.data
  const authenticated = Boolean(session?.authenticated)

  if (authSession.isLoading)
    return (
      <main className="shell">
        <div className="panel muted">Loading authentication…</div>
      </main>
    )
  if (!authenticated) return <AccessRequired />
  return (
    <main className="shell">
      <WorkspaceShell />
    </main>
  )
}

function App() {
  const path = window.location.pathname
  if (path.startsWith('/detail/')) return <AnonTurnDetail token={decodeURIComponent(path.slice('/detail/'.length))} />
  if (path.startsWith('/share/')) return <AnonTurnShare token={decodeURIComponent(path.slice('/share/'.length))} />
  return <AuthenticatedApp />
}

const queryClient = new QueryClient()

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
