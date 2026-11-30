import { type AccountPreferences, type AccountPreferencesResponse, accountPreferencesResponseSchema } from '@cotta/shared/cloud-protocol'
import type { SettingsStore } from './settings-store.js'

/**
 * The account's preferences as this machine last received them from the cloud (stage 4, step 5d): the user's
 * defaults for new sessions, used in place of this daemon's own global settings field by field. They arrive with
 * every heartbeat, so they apply to turns started here without any client (Lark) too. The cloud's schema already
 * refuses a bypass default; it is checked again here, as the cloud may not widen what runs on this machine.
 */
export const ACCOUNT_PREFERENCES_SCOPE = 'account-preferences'

export type CachedAccountPreferences = { version: number; preferences: AccountPreferences }

export function readAccountPreferences(settings?: Pick<SettingsStore, 'getAll'>): CachedAccountPreferences | null {
  const stored = settings?.getAll(ACCOUNT_PREFERENCES_SCOPE)
  const parsed = accountPreferencesResponseSchema.pick({ version: true, preferences: true }).safeParse(stored)
  return parsed.success ? parsed.data : null
}

/** Keeps what the cloud sent when it differs from what is kept; true when it changed. */
export function storeAccountPreferences(settings: Pick<SettingsStore, 'getAll' | 'setMany'>, received: unknown): boolean {
  const parsed = accountPreferencesResponseSchema.safeParse(received)
  if (!parsed.success) return false
  const next = { version: parsed.data.version, preferences: parsed.data.preferences }
  if ((next.preferences.defaultPermissionMode as string | undefined) === 'bypassPermissions') return false
  const current = readAccountPreferences(settings)
  if (current && current.version === next.version && JSON.stringify(current.preferences) === JSON.stringify(next.preferences)) return false
  settings.setMany(ACCOUNT_PREFERENCES_SCOPE, next)
  return true
}

/** The fields the account sets, as global settings keys (the names match); unset ones are left out. */
export function accountSettingsOverlay(preferences: AccountPreferences): Record<string, unknown> {
  return Object.fromEntries(Object.entries(preferences).filter(([, value]) => value !== undefined))
}

export type { AccountPreferencesResponse }
