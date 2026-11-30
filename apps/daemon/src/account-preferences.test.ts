import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readAccountPreferences, storeAccountPreferences } from './account-preferences.js'
import { sendHeartbeat } from './cloud-registration.js'
import { createCottaDatabase } from './database.js'
import { loadOrCreateMachineIdentity } from './machine-identity.js'
import { SqliteSettingsStore } from './settings-store.js'
import { readSettings, resolveTurnOptions } from './turn-options.js'

async function settings() {
  return new SqliteSettingsStore(createCottaDatabase(join(await mkdtemp(join(tmpdir(), 'cotta-prefs-')), 'cotta.sqlite')))
}

describe('account preferences', () => {
  it("take the place of this machine's own defaults, field by field, for every turn", async () => {
    const store = await settings()
    store.setMany('global', { defaultModel: 'haiku', defaultEffort: 'low', defaultPermissionMode: 'plan', timeZone: 'UTC', showDebugNav: true })
    expect(readSettings(store)).toMatchObject({ defaultModel: 'haiku', defaultPermissionMode: 'plan' })
    expect(readSettings(store).accountPreferencesVersion).toBeUndefined()

    expect(storeAccountPreferences(store, { preferences: { defaultModel: 'opus', defaultEffort: 'high', defaultPermissionMode: 'auto', timeZone: 'Asia/Shanghai' }, version: 3, updatedAtMs: 1 })).toBe(
      true,
    )
    expect(readSettings(store)).toMatchObject({
      defaultModel: 'opus',
      defaultEffort: 'high',
      defaultPermissionMode: 'auto',
      timeZone: 'Asia/Shanghai',
      showDebugNav: true,
      accountPreferencesVersion: 3,
    })
    expect(resolveTurnOptions({ settingsStore: store })).toEqual({ permissionMode: 'auto', model: 'opus', effort: 'high' })
    // The same again changes nothing.
    expect(storeAccountPreferences(store, { preferences: { defaultModel: 'opus', defaultEffort: 'high', defaultPermissionMode: 'auto', timeZone: 'Asia/Shanghai' }, version: 3, updatedAtMs: 1 })).toBe(
      false,
    )
  })

  it('never takes a bypass default or something malformed, and keeps the machine value for a time zone it cannot use', async () => {
    const store = await settings()
    store.setMany('global', { defaultPermissionMode: 'default', timeZone: 'UTC' })
    expect(storeAccountPreferences(store, { preferences: { defaultPermissionMode: 'bypassPermissions' }, version: 1, updatedAtMs: 1 })).toBe(false)
    expect(storeAccountPreferences(store, { nonsense: true })).toBe(false)
    expect(readAccountPreferences(store)).toBeNull()

    storeAccountPreferences(store, { preferences: { timeZone: 'Not/AZone', defaultModel: 'opus' }, version: 2, updatedAtMs: 1 })
    expect(readSettings(store)).toMatchObject({ timeZone: 'UTC', accountPreferencesVersion: 2 })
  })

  it('arrive with the heartbeat', async () => {
    const identity = loadOrCreateMachineIdentity(await mkdtemp(join(tmpdir(), 'cotta-identity-')))
    const received: unknown[] = []
    const cloud = (async () =>
      new Response(JSON.stringify({ ok: true, serverTimeMs: 1, accountPreferences: { preferences: { defaultModel: 'opus' }, version: 1, updatedAtMs: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch
    const status = await sendHeartbeat({
      identity,
      record: { machineId: 'm_1', cloudUrl: 'http://cloud.test', registeredAtMs: 0 },
      version: '0.2.0',
      fetch: cloud,
      onAccountPreferences: (value) => received.push(value),
    })
    expect(status).toBe(200)
    expect(received).toEqual([{ preferences: { defaultModel: 'opus' }, version: 1, updatedAtMs: 1 }])
  })
})
