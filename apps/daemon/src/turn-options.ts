import { type AppSettings, appSettingsSchema, type DefaultTurnOption, type EffortLevel, type ModelSelection, matchingCatalogModel, type PermissionMode, supportedEffortLevels } from '@cotta/shared'

export { mergeTranscriptModelEffort, normalizeModelEffortSelection } from '@cotta/shared'

import { accountSettingsOverlay, readAccountPreferences } from './account-preferences.js'
import type { SettingsStore } from './settings-store.js'
import type { TurnOptionsStore } from './turn-options-store.js'

const DEFAULT_MODEL: DefaultTurnOption = 'default'
const DEFAULT_EFFORT: EffortLevel = 'medium'

/**
 * The settings in effect: this daemon's global settings, with the account's preferences (from the cloud) in place of
 * the fields they set. A value the account sends that this daemon cannot use (an unknown time zone) leaves the
 * machine's own value in place.
 */
export function readSettings(settingsStore?: Pick<SettingsStore, 'getAll'>): AppSettings {
  const own = settingsStore?.getAll('global') ?? {}
  const account = readAccountPreferences(settingsStore)
  if (!account) return appSettingsSchema.parse(own)
  const merged = appSettingsSchema.safeParse({ ...own, ...accountSettingsOverlay(account.preferences), accountPreferencesVersion: account.version })
  return merged.success ? merged.data : appSettingsSchema.parse({ ...own, accountPreferencesVersion: account.version })
}

export type ResolvedTurnOptions = {
  permissionMode: PermissionMode
  model: ModelSelection | DefaultTurnOption
  effort: EffortLevel | null
}

export type TurnOptionsStoreReader = Pick<TurnOptionsStore, 'getSessionTurnOptions'>

export function resolveTurnOptions(input: { sessionId?: string; settingsStore?: SettingsStore; turnOptionsStore?: TurnOptionsStoreReader }): ResolvedTurnOptions {
  const globalSettings = readSettings(input.settingsStore)
  const sessionTurnOptions = input.sessionId ? input.turnOptionsStore?.getSessionTurnOptions(input.sessionId) : null
  const sessionModelSet = sessionTurnOptions?.model != null
  return {
    permissionMode: sessionTurnOptions?.permissionMode ?? globalSettings.defaultPermissionMode,
    model: sessionModelSet ? sessionTurnOptions.model! : (globalSettings.defaultModel ?? DEFAULT_MODEL),
    effort: sessionModelSet ? (sessionTurnOptions.effort ?? (sessionTurnOptions.model === DEFAULT_MODEL ? DEFAULT_EFFORT : null)) : globalSettings.defaultEffort,
  }
}

export function sdkEffort(effort: ResolvedTurnOptions['effort'] | DefaultTurnOption): EffortLevel | undefined {
  return !effort || effort === DEFAULT_MODEL ? undefined : effort
}

export function persistedTurnOptions(options: ResolvedTurnOptions) {
  return { ...options, model: options.model, effort: sdkEffort(options.effort) ?? null }
}

export function validateTurnOptions(options: ResolvedTurnOptions, settingsStore?: SettingsStore): { ok: true } | { ok: false; error: 'unsupported_model' | 'unsupported_effort' } {
  const modelValue = options.model
  const effortValue = sdkEffort(options.effort)
  const settings = readSettings(settingsStore)
  const catalog = settings.modelCatalog
  if (!catalog) return { ok: true }
  const model = matchingCatalogModel(catalog.models, modelValue, settings)
  if (!model) return { ok: false, error: 'unsupported_model' }
  if (effortValue && !supportedEffortLevels(model).includes(effortValue)) return { ok: false, error: 'unsupported_effort' }
  return { ok: true }
}
