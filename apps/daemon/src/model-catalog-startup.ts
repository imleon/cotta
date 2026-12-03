import type { ModelCatalogProvider } from './model-catalog.js'
import type { SettingsStore } from './settings-store.js'
import { readSettings } from './turn-options.js'

/**
 * Seeds the model catalog on first startup so the composer and Settings show real model
 * display names immediately instead of the raw `default` sentinel.
 *
 * When `required` (the stock no-provider official-Anthropic path), a failure here is fatal: a client's lazy
 * refresh would fail the same way, so we surface it at boot. Otherwise a boot failure only warns and defers to the
 * lazy refresh (POST /api/settings/model-catalog/refresh).
 */
export async function ensureModelCatalog(store: SettingsStore, provider: ModelCatalogProvider, opts: { required?: boolean } = {}): Promise<void> {
  const required = opts.required ?? true
  if (readSettings(store).modelCatalog) return
  try {
    store.setMany('global', { modelCatalog: await provider() })
  } catch (error) {
    if (!required) {
      console.warn('Model catalog unavailable at startup; deferring to post-login refresh.')
      return
    }
    console.error(
      'Failed to load the model catalog from Claude Code CLI on startup. ' +
        'Check CLI authentication, protocol support, and the claude executable on the service PATH. ' +
        'Fix CLI access and restart Cotta.',
    )
    throw error
  }
}
