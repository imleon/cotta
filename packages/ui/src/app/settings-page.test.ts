import { appSettingsSchema } from '@cotta/shared'
import { describe, expect, it } from 'vitest'
import { preferencesFromSettings, preferencesWithUpdate, settingsWithPreferences } from './settings-page'

const machine = appSettingsSchema.parse({ timeZone: 'UTC', defaultPermissionMode: 'plan', defaultModel: 'haiku', defaultEffort: 'low', showDebugNav: true })

describe('account preferences in the settings form', () => {
  it('show in place of the machine values they cover, leaving the rest', () => {
    expect(settingsWithPreferences(machine, { defaultModel: 'opus', timeZone: 'Asia/Shanghai' })).toMatchObject({
      defaultModel: 'opus',
      timeZone: 'Asia/Shanghai',
      defaultPermissionMode: 'plan',
      showDebugNav: true,
    })
  })

  it('take a form change, never a bypass default or what only a machine has', () => {
    expect(preferencesWithUpdate({ defaultModel: 'opus' }, { defaultModel: 'sonnet', defaultEffort: 'high' })).toEqual({ defaultModel: 'sonnet', defaultEffort: 'high' })
    expect(preferencesWithUpdate({ defaultPermissionMode: 'auto' }, { defaultPermissionMode: 'bypassPermissions' })).toEqual({ defaultPermissionMode: 'auto' })
    expect(preferencesWithUpdate({}, { showDebugNav: true, publicBaseUrl: 'https://x.test' })).toEqual({})
    expect(preferencesWithUpdate({ defaultModel: 'opus', defaultEffort: 'high' }, { defaultModel: null, defaultEffort: null })).toEqual({ defaultEffort: null })
  })

  it("start from a machine's current defaults", () => {
    expect(preferencesFromSettings(machine)).toEqual({
      timeZone: 'UTC',
      defaultPermissionMode: 'plan',
      defaultModel: 'haiku',
      defaultEffort: 'low',
      useOneMillionContext: true,
      autoCompactPercent: null,
    })
    expect(preferencesFromSettings({ ...machine, defaultPermissionMode: 'bypassPermissions' }).defaultPermissionMode).toBeUndefined()
  })
})

describe('release versions', () => {
  it('order prereleases before their release, numerically', async () => {
    const { compareVersions } = await import('./settings-page')
    expect(compareVersions('0.2.0-alpha.6', '0.2.0-alpha.7')).toBeLessThan(0)
    expect(compareVersions('0.2.0-alpha.10', '0.2.0-alpha.9')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0-alpha.7', '0.2.0')).toBeLessThan(0)
    expect(compareVersions('0.2.1', '0.2.0')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0-alpha.7', '0.2.0-alpha.7')).toBe(0)
  })
})
