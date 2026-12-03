import { type AppSettings, type AppSettingsUpdate, compareVersions } from '@cotta/shared'
import { type AccountPreferences, accountPreferencesSchema } from '@cotta/shared/cloud-protocol'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { type MachineScope, MachineScopeProvider, useMachineApi, useMachineDirectory, type WorkbenchMachine } from '../client/machine-scope'
import { type CloudAccountState, type HostAccount, useWorkbenchHost } from '../host/workbench-host'
import { MachineBuildInfo, SettingsPanel } from './settings-panel'

type Props = { settings: AppSettings }

const ACCOUNT_TAB = 'account'
const APP_TAB = 'app'

/** The account's preferences in place of the machine's settings they cover, for the settings form. */
export function settingsWithPreferences(settings: AppSettings, preferences: AccountPreferences): AppSettings {
  const defined = Object.fromEntries(Object.entries(preferences).filter(([, value]) => value !== undefined))
  return { ...settings, ...defined } as AppSettings
}

/** A settings form change applied to the account's preferences; what only a machine has (Show Debug) is left out. */
export function preferencesWithUpdate(preferences: AccountPreferences, update: AppSettingsUpdate): AccountPreferences {
  const next: Record<string, unknown> = { ...preferences }
  if (update.timeZone !== undefined) next.timeZone = update.timeZone
  if (update.defaultPermissionMode !== undefined && update.defaultPermissionMode !== 'bypassPermissions') next.defaultPermissionMode = update.defaultPermissionMode
  if (update.defaultModel !== undefined) next.defaultModel = update.defaultModel ?? undefined
  if (update.defaultEffort !== undefined) next.defaultEffort = update.defaultEffort
  if (update.useOneMillionContext !== undefined) next.useOneMillionContext = update.useOneMillionContext
  if (update.autoCompactPercent !== undefined) next.autoCompactPercent = update.autoCompactPercent
  return accountPreferencesSchema.parse(Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)))
}

/** A machine's current defaults, as the account's first preferences (when it has none yet). */
export function preferencesFromSettings(settings: AppSettings): AccountPreferences {
  return preferencesWithUpdate(
    {},
    {
      timeZone: settings.timeZone,
      defaultPermissionMode: settings.defaultPermissionMode,
      defaultModel: settings.defaultModel ?? undefined,
      defaultEffort: settings.defaultEffort,
      useOneMillionContext: settings.useOneMillionContext,
      autoCompactPercent: settings.autoCompactPercent ?? null,
    },
  )
}

/**
 * Settings. Where the host has the user's Cotta account (Desktop), one tab for the account's preferences (the defaults
 * every machine takes), one for this app, and one per machine (its version, Claude Code CLI, and which defaults it
 * uses). Elsewhere (the transitional web app), the one machine's settings as before.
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
          <AccountTab account={account} settings={props.settings} machines={machines} />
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

/** Asks every connected machine to take the account's new preferences now, and refreshes what each shows. */
async function refreshMachines(machines: readonly WorkbenchMachine[]): Promise<void> {
  await Promise.allSettled(
    machines.map(async (machine) => {
      const scope = machine.scope as MachineScope
      const response = await scope.api.refreshAccountPreferences()
      scope.queryClient?.setQueryData(['settings'], response)
    }),
  )
}

function AccountTab({ account, settings, machines }: { account: HostAccount; settings: AppSettings; machines: readonly WorkbenchMachine[] }) {
  const state = useAccountState(account)
  const queryClient = useQueryClient()
  const signedIn = state?.status === 'signed_in'
  const preferences = useQuery({ queryKey: ['account-preferences'], queryFn: () => account.preferences(), enabled: signedIn, retry: false })
  // An account without preferences yet starts from this machine's current defaults, once.
  const seeded = useRef(false)
  useEffect(() => {
    if (!signedIn || preferences.data?.version !== 0 || seeded.current) return
    seeded.current = true
    void account.savePreferences(preferencesFromSettings(settings)).then(async (saved) => {
      queryClient.setQueryData(['account-preferences'], saved)
      await refreshMachines(machines)
    })
  }, [account, machines, preferences.data?.version, queryClient, settings, signedIn])

  if (!state) return null
  const login = (
    <div className="settings-group">
      <h3 className="settings-group-title">Cotta account</h3>
      {state.status === 'signed_in' ? (
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Signed in as {state.githubLogin}</h3>
            <p className="muted">The defaults below apply on every machine of your account.</p>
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
            <p className="muted">Sign in to keep your defaults for new sessions in your account, the same on every machine. Until then each machine uses its own.</p>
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
  if (!signedIn) return login
  if (preferences.isLoading || preferences.data?.version === 0) return login
  if (!preferences.data)
    return (
      <>
        {login}
        <div className="settings-row">
          <div className="settings-card-copy">
            <h3>Could not load your account's preferences</h3>
            <p className="muted">The Cotta cloud did not answer. Each machine keeps using the defaults it last had.</p>
          </div>
          <div className="settings-card-controls">
            <button type="button" className="settings-logout settings-secondary" onClick={() => void preferences.refetch()}>
              Retry
            </button>
          </div>
        </div>
      </>
    )
  const current = preferences.data.preferences
  return (
    <SettingsPanel
      settings={settingsWithPreferences(settings, current)}
      header={login}
      account={{
        async save(update) {
          const saved = await account.savePreferences(preferencesWithUpdate(current, update))
          queryClient.setQueryData(['account-preferences'], saved)
          await refreshMachines(machines)
        },
      }}
    />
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
      if (code === 'update_unsupported')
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

/** One machine: where it is, which defaults it uses, its version and Claude Code CLI, and an update when it is behind. */
function MachineTab({ machine }: { machine: WorkbenchMachine }) {
  const api = useMachineApi()
  const { machineVersion } = useWorkbenchHost()
  const settings = useQuery({ queryKey: ['settings'], queryFn: api.fetchSettings, retry: false })
  const version = settings.data?.settings.accountPreferencesVersion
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
      <div className="settings-row">
        <div className="settings-card-copy">
          <h3>Defaults for new sessions</h3>
          <p className="muted">
            {version !== undefined ? 'From your Cotta account.' : "This machine's own: it has not received your account's preferences yet (it is not registered, or nobody has signed in)."}
          </p>
        </div>
      </div>
      {settings.data ? <RunnerSetting enabled={settings.data.settings.claudeViaRunner === true} /> : null}
      {machineVersion ? <MachineUpdate target={machineVersion} /> : null}
      {settings.data ? <MachineBuildInfo timeZone={settings.data.settings.timeZone} /> : null}
    </section>
  )
}

/** This machine's own (experimental): start Claude Code under cotta-runner; applies to sessions started afterwards. */
function RunnerSetting({ enabled }: { enabled: boolean }) {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const [saving, setSaving] = useState(false)
  const toggle = async () => {
    setSaving(true)
    try {
      queryClient.setQueryData(['settings'], await api.saveSettings({ claudeViaRunner: !enabled }))
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
      <div className="settings-card-copy">
        <h3>Run Claude Code through cotta-runner</h3>
        <p className="muted">Experimental. Sessions started after the change use it.</p>
      </div>
      <div className="settings-card-controls">
        <button type="button" className="settings-switch" role="switch" aria-label="Run Claude Code through cotta-runner" aria-checked={enabled} disabled={saving} onClick={() => void toggle()}>
          <span className="settings-switch-thumb" />
        </button>
      </div>
    </form>
  )
}
