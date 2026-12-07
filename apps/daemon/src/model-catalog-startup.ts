import type { ModelCatalogProvider } from './model-catalog.js'
import type { SettingsStore } from './settings-store.js'
import { readSettings } from './turn-options.js'

/**
 * Seeds the model catalog on first startup so the composer and Settings show real model display names immediately
 * instead of the raw `default` sentinel.
 *
 * Claude Code is a capability of the machine, not a condition for running: without it (not installed, not signed in,
 * not on the service PATH) the server still runs, so its terminals and history stay usable and apps can show what is
 * missing. Only new sessions need it. Clients read the models from Claude Code itself (`GET /api/v2/machine/models`),
 * and the cache fills later: from a refresh (`POST /api/v2/machine/models/refresh`) or the next Claude Code a session
 * starts.
 */
export async function ensureModelCatalog(store: SettingsStore, provider: ModelCatalogProvider): Promise<void> {
  if (readSettings(store).modelCatalog) return
  try {
    store.setMany('global', { modelCatalog: await provider() })
  } catch (error) {
    console.warn(
      `Claude Code is not usable yet (${error instanceof Error ? error.message : String(error)}). ` +
        'Cotta runs without it: terminals and history work, new sessions need Claude Code ' +
        '(installed, signed in, and on the PATH from `cotta env detect`).',
    )
  }
}
