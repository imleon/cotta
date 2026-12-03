import type { DatabaseSync } from 'node:sqlite'

export interface SettingsStore {
  getAll(scope?: string): Record<string, unknown>
  setMany(scope: string, settings: Record<string, unknown>): void
}

const GLOBAL_SCOPE = 'global'

export class SqliteSettingsStore implements SettingsStore {
  private readonly getAllStatement
  private readonly setStatement
  private readonly deleteStatement

  constructor(private readonly db: DatabaseSync) {
    this.getAllStatement = this.db.prepare('SELECT key, value_json FROM settings WHERE scope = ?')
    this.setStatement = this.db.prepare(`
      INSERT INTO settings (scope, key, value_json, updated_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at_ms = excluded.updated_at_ms
    `)
    this.deleteStatement = this.db.prepare('DELETE FROM settings WHERE scope = ? AND key = ?')
  }

  getAll(scope = GLOBAL_SCOPE): Record<string, unknown> {
    const rows = this.getAllStatement.all(scope) as Array<{ key: string; value_json: string }>
    return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value_json)]))
  }

  setMany(scope: string, settings: Record<string, unknown>): void {
    const entries = Object.entries(settings)
    if (entries.length === 0) return
    const updatedAt = Date.now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const [key, value] of entries) {
        if (value === undefined) this.deleteStatement.run(scope, key)
        else this.setStatement.run(scope, key, JSON.stringify(value), updatedAt)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
