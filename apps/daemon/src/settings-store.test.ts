import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createCottaDatabase } from './database.js'
import { SqliteSettingsStore } from './settings-store.js'

describe('SqliteSettingsStore', () => {
  it('stores scoped settings on the database', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'cotta-settings-')), 'cotta.sqlite')
    const db = createCottaDatabase(path)
    const store = new SqliteSettingsStore(db)

    store.setMany('global', { showDebugNav: false, defaultModel: 'sonnet' })
    store.setMany('global', { defaultModel: 'opus' })
    expect(store.getAll()).toEqual({ showDebugNav: false, defaultModel: 'opus' })
    store.setMany('global', { showDebugNav: undefined })
    expect(store.getAll()).toEqual({ defaultModel: 'opus' })

    store.setMany('global', { showDebugNav: false })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => store.setMany('global', { defaultModel: 'sonnet', broken: circular })).toThrow()
    expect(store.getAll()).toEqual({ defaultModel: 'opus', showDebugNav: false })

    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()).toEqual({ name: 'settings' })
    db.close()
  })
})
