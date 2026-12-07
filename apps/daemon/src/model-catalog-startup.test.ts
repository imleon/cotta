import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureModelCatalog } from './model-catalog-startup.js'
import type { SettingsStore } from './settings-store.js'

afterEach(() => vi.restoreAllMocks())

function store(initial: Record<string, unknown> = {}) {
  let values = { ...initial }
  return {
    getAll: () => values,
    setMany: vi.fn((_scope: string, next: Record<string, unknown>) => {
      values = { ...values, ...next }
    }),
  } as unknown as SettingsStore & { setMany: ReturnType<typeof vi.fn> }
}

describe('ensureModelCatalog', () => {
  it('caches the catalog Claude Code reports, once', async () => {
    const settings = store()
    const provider = vi.fn(async () => ({ models: [] }))
    await ensureModelCatalog(settings, provider)
    await ensureModelCatalog(settings, provider)
    expect(provider).toHaveBeenCalledTimes(1)
    expect(settings.setMany).toHaveBeenCalledWith('global', { modelCatalog: { models: [] } })
  })

  it('lets the server start without Claude Code, and says what is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const settings = store()
    const missing = new Error('Claude Code CLI was not found on the server PATH.')
    await expect(ensureModelCatalog(settings, async () => Promise.reject(missing))).resolves.toBeUndefined()
    expect(settings.setMany).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Claude Code is not usable yet (Claude Code CLI was not found on the server PATH.)'))
  })
})
