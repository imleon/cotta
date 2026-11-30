import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { Database } from './app.js'

/** A node:sqlite stand-in for the D1 binding with the real migrations applied, for fast in-process tests. */
export function testDatabase(): Database & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = ON')
  // Every migration in order, as `wrangler d1 migrations apply` runs them.
  const migrations = new URL('../migrations/', import.meta.url)
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort())
    raw.exec(readFileSync(new URL(file, migrations), 'utf8'))
  return {
    raw,
    prepare(sql) {
      return {
        bind(...values) {
          const params = values as SQLInputValue[]
          return {
            first: async <T>() => (raw.prepare(sql).get(...params) as T | undefined) ?? null,
            all: async <T>() => ({ results: raw.prepare(sql).all(...params) as T[] }),
            run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...params).changes) } }),
          }
        },
      }
    },
  }
}
