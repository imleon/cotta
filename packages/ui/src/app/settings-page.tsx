import { type AppSettings, compareVersions } from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { type MachineScope, MachineScopeProvider, useMachineApi, useMachineDirectory, type WorkbenchMachine } from '../client/machine-scope'
import { type CloudAccountState, type HostAccount, useWorkbenchHost } from '../host/workbench-host'
import { MachineBuildInfo, SettingsPanel } from './settings-panel'

type Props = { settings: AppSettings }

const ACCOUNT_TAB = 'account'
const APP_TAB = 'app'

/**
 * Settings. Where the host has the user's Cotta account (Desktop), one tab for the account (sign-in), one for this
 * app, and one per machine (its defaults for new sessions, version and Claude Code CLI). Elsewhere (the transitional
 * web app), the one machine's settings as before.
 */
export function SettingsPage(props: Props) {
  const { account, checkMachineVersion } = useWorkbenchHost()
  // A release published while the app was open shows as an update as soon as Settings opens.
  useEffect(() => {
    checkMachineVersion?.()
  }, [checkMachineVersion])
  const directory = useMachineDirectory()
  const [tab, setTab] = useState(ACCOUNT_TAB)
  if (!account) return <SettingsPanel {...props} />
  const machines = directory.machines.filter((machine) => machine.scope)
  const current = tab === ACCOUNT_TAB || tab === APP_TAB || machines.some((machine) => machine.id === tab) ? tab : ACCOUNT_TAB
  const tabs = [{ id: ACCOUNT_TAB, label: 'Account' }, { id: APP_TAB, label: 'App' }, ...machines.map((machine) => ({ id: machine.id, label: machine.label }))]
  const machine = machines.find((candidate) => candidate.id === current)
  return (
    <section className="detail-panel settings-panel settings-page" aria-label="Settings">
      <div className="settings-section">
        <h2>Settings</h2>
      </div>
      <div className="settings-tabs" role="tablist" aria-label="Settings">
        {tabs.map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={current === item.id} className="settings-tab" onClick={() => setTab(item.id)}>
            {item.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {current === ACCOUNT_TAB ? (
          <AccountTab account={account} />
        ) : current === APP_TAB ? (
          <AppTab settings={props.settings} machines={machines} />
        ) : machine?.scope ? (
          <MachineScopeProvider scope={machine.scope}>
            <MachineTab machine={machine} />
          </MachineScopeProvider>
        ) : null}
      </div>
    </section>
  )
}

function useAccountState(account: HostAccount): CloudAccountState | null {
  const [state, setState] = useState<CloudAccountState | null>(null)
  useEffect(() => {
    const unsubscribe = account.subscribe(setState)
    void account.state().then(setState)
    return unsubscribe
  }, [account])
  return state
}

/** The app's sign-in to the user's Cotta account: it finds the account's machines and follows their direct addresses. */
function AccountTab({ account }: { account: HostAccount }) {
  const state = useAccountState(account)
  if (!state) return null
  return (
    <div className="settings-group">
      <h3 className="settings-group-title">Cotta account</h3>
      {state.status === 'signed_in' ? (
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Signed in as {state.githubLogin}</h3>
            <p className="muted">Your account's machines show in the sidebar, and machines connected directly are found again when their address changes.</p>
          </div>
          <div className="settings-card-controls">
            <button type="button" className="settings-logout" onClick={() => void account.signOut()}>
              Sign out
            </button>
          </div>
        </div>
      ) : state.status === 'signing_in' ? (
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Finish signing in in your browser…</h3>
          </div>
          <div className="settings-card-controls">
            <button type="button" className="settings-logout settings-secondary" onClick={() => void account.cancelSignIn()}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Not signed in</h3>
            <p className="muted">Sign in to see your account's machines here, and to find machines connected directly when their address changes.</p>
            {state.error ? <p className="error-text">{state.error}</p> : null}
          </div>
          <div className="settings-card-controls">
            <button type="button" className="settings-primary-action" onClick={() => void account.signIn()}>
              Sign in
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** This app's own: Show Debug, on every connected machine (it shapes what they show). */
function AppTab({ settings, machines }: { settings: AppSettings; machines: readonly WorkbenchMachine[] }) {
  const [saving, setSaving] = useState(false)
  const toggle = async (showDebugNav: boolean) => {
    setSaving(true)
    try {
      await Promise.allSettled(
        machines.map(async (machine) => {
          const scope = machine.scope as MachineScope
          scope.queryClient?.setQueryData(['settings'], await scope.api.saveSettings({ showDebugNav }))
        }),
      )
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="settings-group">
      <h3 className="settings-group-title">App</h3>
      <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
        <div className="settings-card-copy">
          <h3>Show Debug</h3>
          <p className="muted">Show debug sources in sessions.</p>
        </div>
        <div className="settings-card-controls">
          <button
            type="button"
            className="settings-switch"
            role="switch"
            aria-label="Show Debug"
            aria-checked={settings.showDebugNav}
            disabled={saving}
            onClick={() => void toggle(!settings.showDebugNav)}
          >
            <span className="settings-switch-thumb" />
          </button>
        </div>
      </form>
    </section>
  )
}

export { compareVersions }

const UPDATE_WAIT_MS = 5 * 60 * 1000

/**
 * Updating a machine that runs an older release than the newest one (this app's, or a later one on GitHub): the daemon installs it and restarts, the app
 * reconnects by itself, and this waits until the machine reports the new version (or shows its installer's log).
 */
function MachineUpdate({ target }: { target: string }) {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const buildInfo = useQuery({ queryKey: ['build-info'], queryFn: api.fetchBuildInfo, retry: false })
  const [state, setState] = useState<{ phase: 'idle' } | { phase: 'updating'; since: number } | { phase: 'failed'; message: string; log?: string | null; command?: string }>({ phase: 'idle' })
  const current = buildInfo.data?.version
  useEffect(() => {
    if (state.phase !== 'updating') return
    const timer = setInterval(async () => {
      // The machine restarts on the new version; asking meanwhile fails until it is back.
      const info = await api.fetchBuildInfo().catch(() => null)
      if (info && compareVersions(info.version, target) >= 0) {
        queryClient.setQueryData(['build-info'], info)
        void queryClient.invalidateQueries({ queryKey: ['settings'] })
        setState({ phase: 'idle' })
      } else if (Date.now() - state.since > UPDATE_WAIT_MS) {
        setState({ phase: 'failed', message: `It still runs ${info?.version ?? 'an older version'}.`, log: await api.fetchMachineUpdateLog().catch(() => null) })
      }
    }, 3000)
    return () => clearInterval(timer)
  }, [api, queryClient, state, target])
  if (!current || compareVersions(current, target) >= 0) return null
  const start = async () => {
    try {
      await api.updateMachine(target)
      setState({ phase: 'updating', since: Date.now() })
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error)
      // Already updating (another click, another App): wait for it like this one's own.
      if (code === 'update_in_progress') setState({ phase: 'updating', since: Date.now() })
      else if (code === 'update_unsupported')
        setState({
          phase: 'failed',
          message: 'This version of Cotta cannot update itself yet. Run this on the machine once; later updates work from here:',
          command: `curl -fsSL https://github.com/imleon/cotta/releases/download/v${target}/install.sh | sh -s -- --version ${target}`,
        })
      else
        setState({
          phase: 'failed',
          message: code === 'not_an_installed_build' ? 'This machine runs Cotta from a source checkout; update it there.' : `The machine did not start the update (${code}).`,
        })
    }
  }
  return (
    <div className="settings-row">
      <div className="settings-card-copy">
        <h3>Update available</h3>
        <p className="muted">
          {state.phase === 'updating'
            ? `Installing ${target}; the machine restarts and reconnects by itself…`
            : `It runs ${current}; the latest is ${target}. Updating installs the release from GitHub there and restarts Cotta (running turns stop).`}
        </p>
        {state.phase === 'failed' ? <p className="error-text">{state.message}</p> : null}
        {state.phase === 'failed' && state.log ? <pre className="settings-update-log">{state.log}</pre> : null}
        {state.phase === 'failed' && state.command ? <pre className="settings-update-log">{state.command}</pre> : null}
      </div>
      <div className="settings-card-controls">
        <button type="button" className="settings-logout" disabled={state.phase === 'updating'} onClick={() => void start()}>
          {state.phase === 'updating' ? 'Updating…' : `Update to ${target}`}
        </button>
      </div>
    </div>
  )
}

/** One machine: where it is, its defaults for new sessions, its version and Claude Code CLI, and an update when it is behind. */
function MachineTab({ machine }: { machine: WorkbenchMachine }) {
  const api = useMachineApi()
  const { machineVersion } = useWorkbenchHost()
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.fetchSettings, retry: false })
  return (
    <section className="settings-group">
      <h3 className="settings-group-title">{machine.label}</h3>
      {machine.detail ? (
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Address</h3>
            <p className="muted mono">{machine.detail}</p>
          </div>
        </div>
      ) : null}
      {settings.data ? <SettingsPanel settings={settings.data.settings} machineTab header={null} /> : null}
      {machineVersion ? <MachineUpdate target={machineVersion} /> : null}
      {settings.data ? <MachineBuildInfo timeZone={settings.data.settings.timeZone} /> : null}
    </section>
  )
}
