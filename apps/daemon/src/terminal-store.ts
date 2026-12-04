import type { DatabaseSync } from 'node:sqlite'

/** A terminal held by cotta-shim, as a later daemon needs it to take the terminal over. Its output is the shim's. */
export type TerminalRecordRow = { id: string; cwd: string; socketPath: string; createdAtMs: number }

/** Where TerminalRegistry keeps its terminals between daemons (`terminals`); an in-memory stand-in when absent. */
export interface TerminalStore {
  save(row: TerminalRecordRow): void
  delete(id: string): void
  list(): TerminalRecordRow[]
}

export class SqliteTerminalStore implements TerminalStore {
  constructor(private readonly db: DatabaseSync) {}

  save(row: TerminalRecordRow): void {
    this.db.prepare('INSERT OR REPLACE INTO terminals (id, cwd, socket_path, created_at_ms) VALUES (?, ?, ?, ?)').run(row.id, row.cwd, row.socketPath, row.createdAtMs)
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM terminals WHERE id = ?').run(id)
  }

  list(): TerminalRecordRow[] {
    const rows = this.db.prepare('SELECT id, cwd, socket_path, created_at_ms FROM terminals ORDER BY created_at_ms').all() as Array<{
      id: string
      cwd: string
      socket_path: string
      created_at_ms: number
    }>
    return rows.map((row) => ({ id: row.id, cwd: row.cwd, socketPath: row.socket_path, createdAtMs: row.created_at_ms }))
  }
}

export class MemoryTerminalStore implements TerminalStore {
  private readonly rows = new Map<string, TerminalRecordRow>()
  save(row: TerminalRecordRow): void {
    this.rows.set(row.id, row)
  }
  delete(id: string): void {
    this.rows.delete(id)
  }
  list(): TerminalRecordRow[] {
    return [...this.rows.values()].sort((a, b) => a.createdAtMs - b.createdAtMs)
  }
}
