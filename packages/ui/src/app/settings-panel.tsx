import {
  type AppSettings,
  type AppSettingsUpdate,
  type AuthSessionResponse,
  allowedOriginSchema,
  type DefaultTurnOption,
  type EffortLevel,
  isSingleUser,
  type ModelCatalogItem,
  type ModelSelection,
  matchingCatalogModel,
  type PermissionMode,
  supportedEffortLevels,
} from '@cotta/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react'
import { useMachineApi } from '../client/machine-scope'
import { useWorkbenchHost } from '../host/workbench-host'
import { DEFAULT_TURN_OPTION, effortLabel, ModelIcon, PERMISSION_MODE_OPTIONS } from './turn-option-controls'

const SETTINGS_MODEL_CATALOG_QUERY_KEY = ['settings-model-catalog'] as const

function timeZoneOffsetMinutes(timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(new Date())
    const name = parts.find((part) => part.type === 'timeZoneName')?.value ?? ''
    const match = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/)
    if (!match) return 0
    const sign = match[1] === '-' ? -1 : 1
    return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0))
  } catch {
    return 0
  }
}

function offsetLabel(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+'
  const abs = Math.abs(minutes)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  return m ? `UTC${sign}${h}:${String(m).padStart(2, '0')}` : `UTC${sign}${h}`
}

const TIME_ZONES = ['UTC', ...Intl.supportedValuesOf('timeZone')]
  .map((value) => ({ value, offset: timeZoneOffsetMinutes(value) }))
  .sort((a, b) => a.offset - b.offset || a.value.localeCompare(b.value))
  .map(({ value, offset }) => ({ value, label: value === 'UTC' ? 'UTC' : `(${offsetLabel(offset)}) ${value}` }))

type ToastState = { message: string; tone: 'success' | 'error' }

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m`
  return `${seconds}s`
}

function formatStartedAt(uptimeSeconds: number, timeZone: string): string {
  const started = new Date(Date.now() - uptimeSeconds * 1000)
  return new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(started)
}

/** Permission icons for Settings: one shared shield outline with a mode-specific glyph inside. */
const PERMISSION_SHIELD_GLYPH: Record<PermissionMode, string> = {
  plan: 'M8.5 10h7M8.5 12.6h4.5',
  dontAsk: 'm8.8 8.6 6.4 6.4',
  default: 'M12 8.6v3.1M12 14.4h.01',
  acceptEdits: 'm8.6 11.6 2.3 2.3 4.5-4.8',
  auto: 'm12 7.6 1.15 2.85 2.85 1.15-2.85 1.15L12 16.6l-1.15-2.85L8 12.6l2.85-1.15L12 7.6Z',
  bypassPermissions: 'm13.2 7.6-4 5.3h2.9l-.8 4 4-5.3h-2.9l.8-4Z',
}

function PermissionShieldIcon({ name }: { name: PermissionMode }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="permission-shield-icon">
      <path d="M12 3 5 5.7v5.3c0 4 2.9 7.2 7 8.3 4.1-1.1 7-4.3 7-8.3V5.7L12 3Z" />
      <path d={PERMISSION_SHIELD_GLYPH[name]} />
    </svg>
  )
}

/**
 * Model-backend provider selection + connect, always shown. With no server allowlist the dropdown
 * holds only Claude Code CLI; operators add third-party backends via COTTA_MODEL_PROVIDERS, which
 * then appear here. Choosing a provider routes turns to its backend; connecting runs the provider's
 * device flow (e.g. ByteCloud QR) to authenticate that backend — it never touches cotta's GitHub
 * session. `children` is the default model/effort picker, folded into this section.
 */
function ProvidersSection({ children }: { children: ReactNode }) {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: api.fetchProviders, retry: false })
  const [flow, setFlow] = useState<{ id: string; flowId: string; userCode: string; verificationUri: string; verificationUriComplete?: string; interval: number } | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!flow) return
    let stopped = false
    let timer: number
    const poll = async () => {
      try {
        const response = await api.pollProviderConnect(flow.id, flow.flowId)
        if (stopped) return
        if (response.status === 'authorized') {
          setFlow(null)
          await queryClient.invalidateQueries({ queryKey: ['providers'] })
          // A fresh connection may make the backend's catalog available; refresh so model menus fill.
          api
            .refreshModelCatalog(null)
            .then((settings) => queryClient.setQueryData(['settings'], settings))
            .catch(() => {})
          return
        }
        timer = window.setTimeout(poll, response.interval * 1000)
      } catch (err) {
        if (stopped) return
        setError(err instanceof Error ? err.message : String(err))
        setFlow(null)
      }
    }
    timer = window.setTimeout(poll, flow.interval * 1000)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [flow, queryClient, api.refreshModelCatalog, api.pollProviderConnect])

  const providers = providersQuery.data?.providers ?? []
  const activeId = providersQuery.data?.activeId ?? null
  const active = providers.find((p) => p.id === activeId) ?? null

  async function selectProvider(id: string | null) {
    setError(null)
    try {
      await api.setActiveProvider(id)
      await queryClient.invalidateQueries({ queryKey: ['providers'] })
      // Switching backend invalidates the stored default model/effort — the old model rarely exists in
      // the new backend's catalog. Reset to default so the user re-picks from the new catalog; persist
      // it before refreshing so the catalog refresh (which must run last, it is the only call that fills
      // the new catalog) reads the already-reset defaults.
      await api.saveSettings({ defaultModel: DEFAULT_TURN_OPTION, defaultEffort: 'medium' })
      const settings = await api.refreshModelCatalog(null)
      queryClient.setQueryData(['settings'], settings)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function connect(id: string) {
    setError(null)
    setConnecting(true)
    try {
      setFlow({ id, ...(await api.startProviderConnect(id)) })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setConnecting(false)
    }
  }

  return (
    <section className="settings-group" aria-labelledby="settings-providers-heading">
      <h3 className="settings-group-title" id="settings-providers-heading">
        Model
      </h3>
      <div className="settings-row">
        <div className="settings-card-copy">
          <h3>Model backend</h3>
          <p className="muted">
            Route turns to a configured model backend, or follow the Claude Code CLI's own login. Add supported third-party backends via COTTA_MODEL_PROVIDERS to make them selectable here.
          </p>
        </div>
        <div className="settings-card-controls">
          <select className="settings-text-input" aria-label="Model backend" value={activeId ?? ''} onChange={(event) => void selectProvider(event.target.value || null)}>
            <option value="">Claude Code CLI</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.connected ? ' ✓' : ''}
              </option>
            ))}
          </select>
        </div>
      </div>
      {active && !active.connected ? (
        <div className="settings-row">
          <div className="settings-card-copy">
            <strong>Connect {active.label}</strong>
            <p className="muted">Authenticate the backend to list and use its models.</p>
          </div>
          <div className="settings-card-controls">
            {flow ? (
              <div className="login-device-flow">
                <p className="muted">Open the sign-in page and enter the code:</p>
                <span className="login-code">{flow.userCode}</span>
                <a className="settings-primary-action" href={flow.verificationUriComplete ?? flow.verificationUri} target="_blank" rel="noreferrer">
                  Open sign-in page
                </a>
                <p className="muted login-waiting">
                  <span className="login-spinner" aria-hidden="true" /> Waiting for authorization…
                </p>
              </div>
            ) : (
              <button type="button" className="settings-primary-action" disabled={connecting} onClick={() => void connect(active.id)}>
                {connecting ? 'Starting…' : 'Connect'}
              </button>
            )}
          </div>
        </div>
      ) : null}
      {error ? <p className="error-text">{error}</p> : null}
      {children}
    </section>
  )
}

/**
 * This machine's Claude Code CLI. Cotta does not install or update it; when it is missing or too old this says how
 * to fix it, and Recheck picks up the change without restarting the daemon.
 */
function ClaudeCliStatusLine() {
  const api = useMachineApi()
  const queryClient = useQueryClient()
  const status = useQuery({ queryKey: ['claude-cli-status'], queryFn: () => api.fetchClaudeCliStatus(), retry: false })
  const [rechecking, setRechecking] = useState(false)
  async function recheck() {
    setRechecking(true)
    try {
      queryClient.setQueryData(['claude-cli-status'], await api.fetchClaudeCliStatus(true))
      await queryClient.invalidateQueries({ queryKey: ['build-info'] })
    } catch {
      await status.refetch()
    } finally {
      setRechecking(false)
    }
  }
  const data = status.data
  if (!data) return <span>{status.isError ? 'Claude Code CLI status unavailable' : 'Checking Claude Code CLI…'}</span>
  if (data.state === 'ready') return <span>{`Claude Code CLI version ${data.version}${data.verified ? '' : ' (newer than this Cotta release was tested with)'}`}</span>
  const problem =
    data.state === 'not_found'
      ? 'Claude Code CLI is not installed on this machine.'
      : data.state === 'unsupported'
        ? `Claude Code CLI ${data.version} is older than ${data.minimumVersion}; run \`claude update\`.`
        : `${data.path} is not a recognized Claude Code CLI.`
  return (
    <span className="settings-cli-problem" role="alert">
      {problem}{' '}
      <a href={data.installDocsUrl} target="_blank" rel="noreferrer noopener">
        Install guide
      </a>{' '}
      <button type="button" className="settings-inline-button" onClick={() => void recheck()} disabled={rechecking}>
        {rechecking ? 'Rechecking…' : 'Recheck'}
      </button>
    </span>
  )
}

export function SettingsPanel({ settings, authSession, onLogout }: { settings: AppSettings; authSession: AuthSessionResponse | undefined; onLogout: () => Promise<void> }) {
  const api = useMachineApi()
  const { origin } = useWorkbenchHost()
  const queryClient = useQueryClient()
  const buildInfo = useQuery({ queryKey: ['build-info'], queryFn: api.fetchBuildInfo, retry: false })
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(settings.defaultPermissionMode)
  const [model, setModel] = useState<ModelSelection | DefaultTurnOption>(settings.defaultModel ?? DEFAULT_TURN_OPTION)
  const [effort, setEffort] = useState<EffortLevel | DefaultTurnOption>(settings.defaultEffort ?? DEFAULT_TURN_OPTION)
  const [publicBaseUrl, setPublicBaseUrl] = useState<string>(settings.publicBaseUrl ?? '')
  const [sharingEnabled, setSharingEnabled] = useState<boolean>(!!settings.publicBaseUrl)
  const [publicBaseUrlError, setPublicBaseUrlError] = useState(false)
  const focusPublicBaseUrlRef = useRef(false)
  const [status, setStatus] = useState<ToastState | null>(null)
  const [saving, setSaving] = useState(false)
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [menuModelValue, setMenuModelValue] = useState<ModelSelection | null>(null)
  const [effortMenuPosition, setEffortMenuPosition] = useState<CSSProperties>()
  const [githubEditing, setGithubEditing] = useState(false)
  const [githubAllowedUsers, setGithubAllowedUsers] = useState('')
  const [githubError, setGithubError] = useState<string | null>(null)
  const permissionMenuRef = useRef<HTMLDivElement | null>(null)
  const modelMenuRef = useRef<HTMLDivElement | null>(null)
  const githubDialogRef = useRef<HTMLDialogElement | null>(null)
  const selectedPermission = PERMISSION_MODE_OPTIONS.find((option) => option.value === permissionMode)
  const catalogModels = settings.modelCatalog?.models ?? []
  const selectedModel = matchingCatalogModel(catalogModels, model, settings)
  const menuModel = menuModelValue == null ? undefined : catalogModels.find((item) => item.value === menuModelValue)
  const effortLevels = supportedEffortLevels(selectedModel)
  const triggerModelLabel = selectedModel?.displayName || selectedModel?.value || model

  useEffect(() => {
    setPermissionMode(settings.defaultPermissionMode)
    setModel(settings.defaultModel ?? DEFAULT_TURN_OPTION)
    setEffort(settings.defaultEffort ?? DEFAULT_TURN_OPTION)
  }, [settings.defaultPermissionMode, settings.defaultModel, settings.defaultEffort])

  useEffect(() => {
    if (!catalogModels.length) return
    if (!selectedModel) {
      setModel(DEFAULT_TURN_OPTION)
      setEffort('medium')
      return
    }
    if (!effortLevels.length) setEffort(DEFAULT_TURN_OPTION)
    else if (effort === DEFAULT_TURN_OPTION || !effortLevels.includes(effort)) setEffort(effortLevels.includes('medium') ? 'medium' : effortLevels[0]!)
  }, [catalogModels.length, selectedModel, effort, effortLevels])

  const catalogQuery = useQuery({
    queryKey: SETTINGS_MODEL_CATALOG_QUERY_KEY,
    queryFn: async () => {
      const response = await api.refreshModelCatalog(null)
      queryClient.setQueryData(['settings'], response)
      return response
    },
    enabled: modelMenuOpen,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  })

  useEffect(() => {
    if (modelMenuOpen) return
    queryClient.removeQueries({ queryKey: SETTINGS_MODEL_CATALOG_QUERY_KEY, exact: true })
  }, [modelMenuOpen, queryClient])

  useEffect(() => {
    if (!permissionMenuOpen && !modelMenuOpen) return
    function closeOnOutsidePointer(event: globalThis.PointerEvent) {
      const target = event.target as Node
      if (permissionMenuRef.current?.contains(target) || modelMenuRef.current?.contains(target)) return
      setPermissionMenuOpen(false)
      setModelMenuOpen(false)
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setPermissionMenuOpen(false)
        setModelMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [permissionMenuOpen, modelMenuOpen])
  useEffect(() => {
    if (!status) return
    const timer = window.setTimeout(() => setStatus(null), 2200)
    return () => window.clearTimeout(timer)
  }, [status])

  function showEffortMenu(option: ModelCatalogItem, target: HTMLElement) {
    const menu = modelMenuRef.current?.querySelector('.model-effort-menu')
    if (!(menu instanceof HTMLElement)) return
    const itemRect = target.getBoundingClientRect()
    const menuRect = menu.getBoundingClientRect()
    const effortCount = option.supportedEffortLevels?.length ?? 0
    const effortMenuHeight = Math.min(220, effortCount * 38 + 16)
    const alignedTop = itemRect.top - menuRect.top
    const maxTop = window.innerHeight - menuRect.top - effortMenuHeight - 16
    setMenuModelValue(option.value)
    setEffortMenuPosition({ top: Math.max(8, Math.min(alignedTop, maxTop)) })
  }

  function chooseModel(option: ModelCatalogItem) {
    const nextEffort = option.supportsEffort && option.supportedEffortLevels?.includes('medium') ? 'medium' : DEFAULT_TURN_OPTION
    void saveModelDefault(option.value, nextEffort)
  }

  function chooseEffort(option: ModelCatalogItem, nextEffort: EffortLevel) {
    void saveModelDefault(option.value, nextEffort)
  }

  async function save(update: AppSettingsUpdate) {
    setSaving(true)
    setStatus(null)
    try {
      const response = await api.saveSettings(update)
      queryClient.setQueryData(['settings'], response)
      setStatus({ message: 'Saved', tone: 'success' })
    } catch (error) {
      setStatus({ message: error instanceof Error ? error.message : String(error), tone: 'error' })
    } finally {
      setSaving(false)
    }
  }

  const githubConfigQuery = useQuery({ queryKey: ['github-config'], queryFn: api.fetchGitHubConfig, enabled: githubEditing, retry: false, gcTime: 0, staleTime: 0, refetchOnWindowFocus: false })
  useEffect(() => {
    if (githubEditing && githubConfigQuery.data) {
      setGithubAllowedUsers(githubConfigQuery.data.allowedUsers)
    }
  }, [githubEditing, githubConfigQuery.data])

  useEffect(() => {
    const dialog = githubDialogRef.current
    if (!dialog) return
    if (githubEditing) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) dialog.close()
  }, [githubEditing])

  function closeGithubEditor() {
    // Esc / backdrop must not dismiss mid-save, or a failed save would report into an unmounted dialog.
    if (saving) return
    setGithubError(null)
    setGithubEditing(false)
  }

  async function saveGithub() {
    setSaving(true)
    setGithubError(null)
    try {
      await api.saveGitHubConfig({ allowedUsers: githubAllowedUsers.trim() })
      setGithubEditing(false)
      // When the allowed login changes the server revokes every session, so re-reading the shared auth
      // query drives the app back to the login gate; when it doesn't, the panel stays mounted and we must
      // clear `saving` ourselves or the whole Settings panel stays disabled.
      await queryClient.refetchQueries({ queryKey: ['auth-session'] })
    } catch (error) {
      setGithubError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  async function savePermissionDefault(nextPermissionMode: PermissionMode) {
    setPermissionMode(nextPermissionMode)
    setPermissionMenuOpen(false)
    await save({ defaultPermissionMode: nextPermissionMode })
  }

  async function saveTimeZone(timeZone: string) {
    await save({ timeZone })
  }

  async function saveModelDefault(nextModel: ModelSelection | DefaultTurnOption, nextEffort: EffortLevel | DefaultTurnOption) {
    setModel(nextModel)
    setEffort(nextEffort)
    setModelMenuOpen(false)
    await save({ defaultModel: nextModel, defaultEffort: nextEffort === DEFAULT_TURN_OPTION ? 'medium' : nextEffort })
  }

  async function saveUseOneMillionContext(useOneMillionContext: boolean) {
    await save({ useOneMillionContext })
  }

  async function saveAutoCompactPercent(value: string) {
    await save({ autoCompactPercent: value ? Number(value) : null })
  }

  async function saveShowDebugNav(showDebugNav: boolean) {
    await save({ showDebugNav })
  }

  async function savePublicBaseUrl(next: string) {
    const trimmed = next.trim()
    setPublicBaseUrl(trimmed)
    setPublicBaseUrlError(false)
    await save({ publicBaseUrl: trimmed || null })
  }

  async function toggleSharing(enabled: boolean) {
    setSharingEnabled(enabled)
    // Enabling reveals the input and focuses it so the user can type the URL straight away.
    if (enabled) focusPublicBaseUrlRef.current = true
    // Disabling clears the URL (an empty URL is the off state server-side).
    else if (publicBaseUrl) await savePublicBaseUrl('')
  }

  async function handlePublicBaseUrlBlur() {
    const trimmed = publicBaseUrl.trim()
    // An empty field means the user backed out of enabling sharing — flip the switch back off.
    if (!trimmed) {
      setPublicBaseUrlError(false)
      await savePublicBaseUrl('')
      setSharingEnabled(false)
      return
    }
    // Reject anything that is not a canonical http(s) origin before it reaches the server.
    if (!allowedOriginSchema.safeParse(trimmed).success) {
      setPublicBaseUrlError(true)
      return
    }
    await savePublicBaseUrl(trimmed)
  }

  return (
    <section className="detail-panel settings-panel" aria-label="Settings">
      <div className="settings-section">
        <h2>Settings</h2>
        <p className="muted">Tune how Cotta works so every session fits the way you work.</p>
      </div>

      <ProvidersSection>
        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Default model / effort</h3>
            <p className="muted">Model and effort new composer turns start with.</p>
          </div>
          <div className="settings-card-controls">
            <div className="model-effort-picker settings-picker" ref={modelMenuRef}>
              <button
                type="button"
                className="model-effort-trigger settings-model-trigger"
                aria-haspopup="menu"
                aria-expanded={modelMenuOpen}
                onClick={() => {
                  setMenuModelValue(null)
                  setModelMenuOpen((open) => !open)
                }}
              >
                <span className="model-effort-trigger-icon" aria-hidden="true">
                  <ModelIcon value={selectedModel?.value ?? model} />
                </span>
                <span className="model-effort-trigger-copy">
                  <span className="model-effort-trigger-model">{triggerModelLabel}</span>
                  {selectedModel?.supportsEffort && effort !== DEFAULT_TURN_OPTION ? <span className="model-effort-trigger-effort">{effortLabel(effort)}</span> : null}
                </span>
              </button>
              {modelMenuOpen ? (
                <div className="model-effort-menu settings-menu" role="menu" aria-label="Default model and effort">
                  {catalogQuery.isFetching ? <div className="model-effort-hint">Loading model catalog…</div> : null}
                  {!catalogQuery.isFetching && !catalogModels.length ? <div className="model-effort-hint">No models found.</div> : null}
                  {/* biome-ignore lint/a11y/useSemanticElements: menu item group inside role="menu"; <fieldset> adds UA border/padding/min-width */}
                  <div className="model-effort-models" role="group" aria-label="Models">
                    {catalogModels.map((option) => {
                      const active = menuModel?.value === option.value
                      const selected = selectedModel?.value === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          className="model-effort-option"
                          role="menuitem"
                          aria-current={active}
                          onMouseEnter={(event) => showEffortMenu(option, event.currentTarget)}
                          onFocus={(event) => showEffortMenu(option, event.currentTarget)}
                          onClick={(event) => (option.supportsEffort && option.supportedEffortLevels?.length ? showEffortMenu(option, event.currentTarget) : chooseModel(option))}
                        >
                          <span className="model-effort-option-icon" aria-hidden="true">
                            <ModelIcon value={option.value} />
                          </span>
                          <span className="model-effort-option-title">{option.displayName || option.value}</span>
                          {selected ? (
                            <span className="model-effort-option-check" aria-hidden="true">
                              ✓
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                  {menuModel?.supportsEffort && menuModel.supportedEffortLevels?.length ? (
                    // biome-ignore lint/a11y/useSemanticElements: menu item group inside role="menu"; <fieldset> adds UA border/padding/min-width
                    <div className="model-effort-efforts" style={effortMenuPosition} role="group" aria-label={`${menuModel.displayName || menuModel.value} efforts`}>
                      {supportedEffortLevels(menuModel).map((level) => {
                        const selected = selectedModel?.value === menuModel.value && effort === level
                        return (
                          <button
                            key={`${menuModel.value}:${level}`}
                            type="button"
                            className="model-effort-option model-effort-option-compact"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => chooseEffort(menuModel, level)}
                          >
                            <span className="model-effort-option-title">{effortLabel(level)}</span>
                            {selected ? (
                              <span className="model-effort-option-check" aria-hidden="true">
                                ✓
                              </span>
                            ) : null}
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </form>

        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Use 1M context</h3>
            <p className="muted">Use million-token model variants when the catalog offers them.</p>
          </div>
          <div className="settings-card-controls">
            <button
              type="button"
              className="settings-switch"
              role="switch"
              aria-checked={settings.useOneMillionContext !== false}
              disabled={saving}
              onClick={() => void saveUseOneMillionContext(settings.useOneMillionContext === false)}
            >
              <span className="settings-switch-thumb" />
            </button>
          </div>
        </form>

        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Auto-compact percent</h3>
            <p className="muted">Compact the context when it reaches this percent full. Empty uses the SDK default.</p>
          </div>
          <div className="settings-card-controls">
            <select className="settings-select" value={settings.autoCompactPercent?.toString() ?? ''} disabled={saving} onChange={(event) => void saveAutoCompactPercent(event.target.value)}>
              <option value="">Default</option>
              {Array.from({ length: 41 }, (_, index) => 60 + index).map((percent) => (
                <option key={percent} value={percent}>
                  {percent}%
                </option>
              ))}
            </select>
          </div>
        </form>
      </ProvidersSection>

      <section className="settings-group">
        <h3 className="settings-group-title">Permission</h3>

        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Default permission</h3>
            <p className="muted">Starting permission mode for new composer turns.</p>
          </div>
          <div className="settings-card-controls">
            <div className="permission-mode-picker settings-picker" ref={permissionMenuRef}>
              <button
                type="button"
                className="turn-tool-button permission-mode-trigger settings-trigger"
                aria-haspopup="menu"
                aria-expanded={permissionMenuOpen}
                onClick={() => setPermissionMenuOpen((open) => !open)}
              >
                <PermissionShieldIcon name={permissionMode} />
                <span>{selectedPermission?.label ?? permissionMode}</span>
              </button>
              {permissionMenuOpen ? (
                <div className="permission-mode-menu settings-menu" role="menu" aria-label="Default permission mode">
                  {PERMISSION_MODE_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className="permission-mode-option"
                      role="menuitemradio"
                      aria-checked={permissionMode === option.value}
                      onClick={() => void savePermissionDefault(option.value)}
                    >
                      <span className="permission-mode-option-icon" aria-hidden="true">
                        <PermissionShieldIcon name={option.value} />
                      </span>
                      <span className="permission-mode-option-copy">
                        <span className="permission-mode-option-title">{option.label}</span>
                        <span className="permission-mode-option-description">{option.description}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <p className="settings-picked-copy">{selectedPermission?.description}</p>
          </div>
        </form>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">General</h3>
        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <label htmlFor="settings-time-zone">Time zone</label>
            <p className="muted">Used for all dates and times across Cotta.</p>
          </div>
          <div className="settings-card-controls">
            <select id="settings-time-zone" className="settings-select" value={settings.timeZone} disabled={saving} onChange={(event) => void saveTimeZone(event.target.value)}>
              {TIME_ZONES.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
        </form>

        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Show Debug</h3>
            <p className="muted">Show the Debug entry in the app navigation.</p>
          </div>
          <div className="settings-card-controls">
            <button type="button" className="settings-switch" role="switch" aria-checked={settings.showDebugNav} disabled={saving} onClick={() => void saveShowDebugNav(!settings.showDebugNav)}>
              <span className="settings-switch-thumb" />
            </button>
          </div>
        </form>
      </section>

      <section className="settings-group">
        <h3 className="settings-group-title">Sharing</h3>
        <form className="settings-row" onSubmit={(event) => event.preventDefault()}>
          <div className="settings-card-copy">
            <h3>Enable sharing</h3>
            <p className="muted">Turn on to share Turns through public links and show Detail links on Lark cards. Needs a public base URL below.</p>
          </div>
          <div className="settings-card-controls">
            <button
              type="button"
              className="settings-switch"
              role="switch"
              aria-label="Enable sharing"
              aria-checked={sharingEnabled}
              disabled={saving}
              onClick={() => void toggleSharing(!sharingEnabled)}
            >
              <span className="settings-switch-thumb" />
            </button>
          </div>
        </form>
        {sharingEnabled ? (
          <form className="settings-row settings-row-stacked" onSubmit={(event) => event.preventDefault()}>
            <div className="settings-card-copy">
              <h3>Public base URL</h3>
              <p className="muted">Origin used to build Lark Detail links. Sharing stays off until this is set.</p>
            </div>
            <div className="settings-origins">
              <div className="settings-origin-field">
                <input
                  type="text"
                  className={`settings-text-input settings-origin-input${publicBaseUrlError ? ' settings-input-invalid' : ''}`}
                  aria-label="Public base URL"
                  aria-invalid={publicBaseUrlError}
                  placeholder="https://cotta.example.com"
                  ref={(node) => {
                    if (node && focusPublicBaseUrlRef.current) {
                      focusPublicBaseUrlRef.current = false
                      node.focus()
                    }
                  }}
                  value={publicBaseUrl}
                  disabled={saving}
                  onChange={(event) => {
                    setPublicBaseUrl(event.target.value)
                    if (publicBaseUrlError) setPublicBaseUrlError(false)
                  }}
                  onBlur={() => void handlePublicBaseUrlBlur()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
                {origin ? (
                  <button
                    type="button"
                    className="settings-origin-pill"
                    disabled={saving}
                    // Keep focus on the input so its blur (which would flip the switch off on an empty field) never fires before this fills it.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => void savePublicBaseUrl(origin)}
                    title={`Use ${origin}`}
                  >
                    Use {origin}
                  </button>
                ) : null}
              </div>
              {publicBaseUrlError ? <p className="settings-input-error">Enter a canonical http(s) origin, e.g. https://cotta.example.com — no path, query, or trailing slash.</p> : null}
            </div>
          </form>
        ) : null}
      </section>

      {authSession?.authenticated && authSession.user ? (
        <section className="settings-group" aria-labelledby="settings-account-heading">
          <h3 className="settings-group-title" id="settings-account-heading">
            Account
          </h3>
          <div className="settings-row settings-account">
            <div className="settings-account-profile">
              <span className="settings-account-avatar" aria-hidden="true">
                {authSession.user.avatarUrl ? (
                  <img src={authSession.user.avatarUrl} alt="" />
                ) : (
                  <svg viewBox="0 0 20 20" aria-hidden="true">
                    <circle cx="10" cy="7" r="3" />
                    <path d="M4.5 17a5.5 5.5 0 0 1 11 0" />
                  </svg>
                )}
              </span>
              <div className="settings-card-copy settings-account-copy">
                <strong>{authSession.user.name || authSession.user.login}</strong>
                {authSession.user.name ? <span className="muted">@{authSession.user.login}</span> : null}
              </div>
            </div>
            <div className="settings-card-controls settings-account-actions">
              <button
                type="button"
                className="settings-logout settings-secondary"
                onClick={() => {
                  setGithubError(null)
                  setGithubEditing((open) => !open)
                }}
              >
                Change account
              </button>
              <button type="button" className="settings-logout" onClick={() => void onLogout()}>
                Logout
              </button>
            </div>
          </div>
          {githubEditing ? (
            // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click-to-close; keyboard closes via native dialog Escape (onCancel)
            <dialog
              ref={githubDialogRef}
              className="settings-github-dialog"
              aria-labelledby="settings-github-title"
              onCancel={(event) => {
                event.preventDefault()
                closeGithubEditor()
              }}
              onClick={(event) => {
                if (event.target === event.currentTarget) closeGithubEditor()
              }}
            >
              <div className="settings-github-shell">
                <div className="settings-card-copy">
                  <h3 id="settings-github-title">Change account</h3>
                  <p className="muted">
                    Sign in is restricted to one GitHub user. Enter the username allowed to sign in. Changing the allowed user signs out every session on all devices — sign in again as that user.
                  </p>
                </div>
                <label className="settings-github-field">
                  Allowed user
                  <input
                    className="settings-text-input"
                    placeholder="GitHub username, e.g. octocat"
                    value={githubAllowedUsers}
                    disabled={saving || githubConfigQuery.isFetching}
                    onChange={(event) => setGithubAllowedUsers(event.target.value)}
                  />
                </label>
                {githubConfigQuery.isError ? <p className="error-text">Failed to load current config.</p> : null}
                {githubError ? <p className="error-text">{githubError}</p> : null}
                {githubAllowedUsers.trim() && !isSingleUser(githubAllowedUsers) ? <p className="error-text">Enter exactly one GitHub username (no spaces or commas).</p> : null}
                <div className="settings-github-actions">
                  <button type="button" className="settings-logout settings-secondary" disabled={saving} onClick={closeGithubEditor}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="settings-primary-action"
                    disabled={saving || githubConfigQuery.isFetching || githubConfigQuery.isError || !isSingleUser(githubAllowedUsers)}
                    onClick={() => void saveGithub()}
                  >
                    Save
                  </button>
                </div>
              </div>
            </dialog>
          ) : null}
        </section>
      ) : null}

      {status ? (
        <div className={`settings-toast settings-toast-${status.tone}`} role="status">
          {status.message}
        </div>
      ) : null}

      {buildInfo.data ? (
        <footer className="settings-build-info">
          <span>
            Cotta version {buildInfo.data.version}
            {buildInfo.data.commit ? (
              <>
                {' (commit '}
                <code>{buildInfo.data.commit}</code>)
              </>
            ) : null}
          </span>
          <ClaudeCliStatusLine />
          <span>
            Started {formatStartedAt(buildInfo.data.uptimeSeconds, settings.timeZone)} ({formatUptime(buildInfo.data.uptimeSeconds)})
          </span>
        </footer>
      ) : null}
    </section>
  )
}
