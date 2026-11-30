import type { AppSettings, AppSettingsUpdate, AuthSessionResponse } from '@cotta/shared'
import { type AccountPreferences, accountPreferencesSchema } from '@cotta/shared/cloud-protocol'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { type MachineScope, MachineScopeProvider, useMachineApi, useMachineDirectory, type WorkbenchMachine } from '../client/machine-scope'
import { type CloudAccountState, type HostAccount, useWorkbenchHost } from '../host/workbench-host'
import { MachineBuildInfo, SettingsPanel } from './settings-panel'

type Props = { settings: AppSettings; authSession: AuthSessionResponse | undefined; onLogout: () => Promise<void> }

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
  const { account } = useWorkbenchHost()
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
      authSession={undefined}
      onLogout={async () => {}}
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

/** This app's own: Show Debug, on every connected machine (it shapes what they show, Lark cards too). */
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
          <p className="muted">Show debug sources in sessions and on Lark cards.</p>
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

/** One machine: where it is, which defaults it uses, its version and Claude Code CLI. */
function MachineTab({ machine }: { machine: WorkbenchMachine }) {
  const api = useMachineApi()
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
      {settings.data ? <MachineBuildInfo timeZone={settings.data.settings.timeZone} /> : null}
    </section>
  )
}
