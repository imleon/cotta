import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { cacheDatabasePath, createCottaDatabase } from './database.js'

const roots: string[] = []

async function tempRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function database() {
  const root = await tempRoot('cotta-database-')
  return createCottaDatabase(join(root, 'cotta.sqlite'))
}

async function databasePath() {
  return join(await tempRoot('cotta-database-'), 'cotta.sqlite')
}

/** Names of one kind of object in one attached database, sorted. */
function names(db: DatabaseSync, schema: 'main' | 'cache', type: 'table' | 'index' | 'trigger', table?: string): string[] {
  return (
    db
      .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ${table ? 'AND tbl_name = ? AND sql IS NOT NULL' : ''} ORDER BY name`)
      .all(...(table ? [type, table] : [type])) as Array<{ name: string }>
  ).map((row) => row.name)
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

const STATE_TABLES = ['live_runtimes', 'request_receipts', 'session_pins', 'session_settings', 'settings', 'terminals', 'turn_meta_live']
const CACHE_TABLES = [
  'project_index',
  'session_index',
  'session_raw_transcript_lines',
  'session_search_documents',
  'session_search_fts',
  'session_search_fts_config',
  'session_search_fts_data',
  'session_search_fts_docsize',
  'session_search_fts_idx',
  'session_search_state',
  'session_subagents',
  'token_usage_stats',
  'turn_meta_transcript',
]

/** An old single-file database at `version` holding the tables named, as the migrations from it expect. */
function oldDatabase(path: string, version: number, sql: string): void {
  const db = new DatabaseSync(path)
  db.exec(`${sql}\nPRAGMA user_version = ${version};`)
  db.close()
}

const insertTurn = `
  INSERT INTO turn_meta_transcript (
    project_key, transcript_path, session_id, primary_user_uuid,
    primary_timestamp_ms, primary_byte_offset, primary_entrypoint,
    file_mtime_ms, file_size, scan_byte_offset, created_at_ms, updated_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

describe('Cotta database', () => {
  it('keeps state and the transcript cache in two files, and reopens them unchanged', async () => {
    const path = await databasePath()
    createCottaDatabase(path).close()
    const db = createCottaDatabase(path)

    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(cacheDatabasePath(path))).mode & 0o777).toBe(0o600)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    expect(db.prepare('PRAGMA cache.user_version').get()).toEqual({ user_version: 1 })
    expect(names(db, 'main', 'table')).toEqual(STATE_TABLES)
    expect(names(db, 'cache', 'table')).toEqual(CACHE_TABLES)
    expect(db.prepare('PRAGMA main.journal_size_limit').get()).toEqual({ journal_size_limit: 16 * 1024 * 1024 })
    expect(db.prepare('PRAGMA cache.journal_size_limit').get()).toEqual({ journal_size_limit: 16 * 1024 * 1024 })

    // Cotta's per-session choices live with the state; the index keeps only what transcripts tell.
    expect(columns(db, 'session_settings')).toEqual([
      'session_id',
      'permission_mode',
      'pre_plan_permission_mode',
      'model',
      'effort',
      'turn_options_observed_at_ms',
      'context_usage_json',
      'context_usage_updated_at_ms',
      'updated_at_ms',
    ])
    expect(columns(db, 'session_index')).toContain('last_visible_message_at_ms')
    expect(columns(db, 'session_index')).not.toContain('permission_mode')
    expect(columns(db, 'session_index')).not.toContain('context_usage_json')
    expect(names(db, 'cache', 'index', 'session_index')).toEqual(['session_index_by_project', 'session_index_by_project_activity'])
    expect(names(db, 'cache', 'index', 'session_subagents')).toEqual(['session_subagents_by_session_parent', 'session_subagents_by_session_turn'])
    expect(names(db, 'cache', 'index', 'session_search_documents')).toEqual(['session_search_documents_by_session'])
    expect(names(db, 'cache', 'trigger')).toEqual(['session_search_documents_ad', 'session_search_documents_ai', 'session_search_documents_au'])
    expect(names(db, 'cache', 'index', 'session_raw_transcript_lines')).toEqual([
      'session_raw_transcript_lines_by_owner',
      'session_raw_transcript_lines_by_session_line',
      'session_raw_transcript_lines_by_uuid',
    ])
    expect(names(db, 'cache', 'index', 'turn_meta_transcript')).toEqual([
      'turn_meta_transcript_by_duration_uuid',
      'turn_meta_transcript_by_path_offset',
      'turn_meta_transcript_by_session_offset',
      'turn_meta_transcript_by_session_time',
      'turn_meta_transcript_by_session_uuid',
      'turn_meta_transcript_by_time_session',
    ])
    const searchDocumentDdl = (db.prepare("SELECT sql FROM cache.sqlite_master WHERE type = 'table' AND name = 'session_search_documents'").get() as { sql: string }).sql
    expect(searchDocumentDdl).toContain('UNIQUE (session_id, field, logical_message_id, content_block_index)')
    db.close()
  })

  it('opens only the state for a command next to a running server, never touching the cache', async () => {
    const path = await databasePath()
    const db = createCottaDatabase(path, { cache: false })
    expect(names(db, 'main', 'table')).toEqual(STATE_TABLES)
    expect(db.prepare("SELECT name FROM pragma_database_list WHERE name = 'cache'").get()).toBeUndefined()
    db.close()
    expect(existsSync(cacheDatabasePath(path))).toBe(false)
  })

  it('rebuilds a cache of another schema version and keeps the state', async () => {
    const path = await databasePath()
    const db = createCottaDatabase(path)
    db.prepare("INSERT INTO settings (scope, key, value_json, updated_at_ms) VALUES ('global', 'kept', '1', 1)").run()
    db.prepare("INSERT INTO session_index (session_id, is_valid_session_id, updated_at_ms) VALUES ('derived', 1, 1)").run()
    db.close()
    const cache = new DatabaseSync(cacheDatabasePath(path))
    cache.exec('PRAGMA user_version = 999')
    cache.close()

    const reopened = createCottaDatabase(path)
    expect(reopened.prepare('PRAGMA cache.user_version').get()).toEqual({ user_version: 1 })
    expect(reopened.prepare('SELECT count(*) AS n FROM session_index').get()).toEqual({ n: 0 })
    expect(reopened.prepare("SELECT key FROM settings WHERE key = 'kept'").get()).toEqual({ key: 'kept' })
    reopened.close()
  })

  it.each([26, 31, 32, 33, 34, 35, 37, 40, 41, 42])('rejects non-current schema version %s', async (version) => {
    const path = await databasePath()
    oldDatabase(path, version, 'CREATE TABLE stale_table (id INTEGER PRIMARY KEY);')
    expect(() => createCottaDatabase(path)).toThrow(
      `Unsupported Cotta database schema version ${version}; preserve the database and apply a one-time transactional migration to version 53 based on the actual DDL differences`,
    )
  })

  it('splits a version 49 database: per-session settings stay, derived tables leave, the old file is kept', async () => {
    const path = await databasePath()
    oldDatabase(
      path,
      49,
      `
      CREATE TABLE settings (scope TEXT, key TEXT, value_json TEXT, updated_at_ms INTEGER, PRIMARY KEY (scope, key));
      INSERT INTO settings VALUES ('global', 'modelCatalog', '{}', 1);
      CREATE TABLE session_pins (session_id TEXT PRIMARY KEY, pinned_at_ms INTEGER); INSERT INTO session_pins VALUES ('a', 5);
      CREATE TABLE trusted_clients (client_id TEXT); INSERT INTO trusted_clients VALUES ('kept');
      CREATE TABLE request_receipts (kind TEXT); CREATE TABLE client_pairing_requests (code TEXT); CREATE TABLE direct_pair_codes (code TEXT);
      CREATE TABLE turn_meta_live (session_id TEXT); INSERT INTO turn_meta_live VALUES ('a');
      CREATE TABLE session_index (
        session_id TEXT PRIMARY KEY, current_project_id TEXT, permission_mode TEXT, pre_plan_permission_mode TEXT, model TEXT, effort TEXT,
        turn_options_observed_at_ms INTEGER, context_usage_json TEXT, context_usage_updated_at_ms INTEGER, updated_at_ms INTEGER
      );
      INSERT INTO session_index VALUES ('a', 'p', 'plan', 'acceptEdits', 'opus', 'high', 10, '{"totalTokens":1}', 11, 12);
      INSERT INTO session_index VALUES ('b', 'p', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 13);
      CREATE TABLE session_raw_transcript_lines (session_id TEXT, raw_json TEXT); INSERT INTO session_raw_transcript_lines VALUES ('a', '{}');
      CREATE TABLE project_index (project_id TEXT); CREATE TABLE token_usage_stats (id TEXT); CREATE TABLE turn_meta_transcript (id TEXT);
      CREATE TABLE session_subagents (id TEXT); CREATE TABLE session_search_documents (id TEXT); CREATE TABLE session_search_state (id TEXT);
      CREATE VIRTUAL TABLE session_search_fts USING fts5(content);
    `,
    )

    const db = createCottaDatabase(path)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    expect(names(db, 'main', 'table')).toEqual(['live_runtimes', 'request_receipts', 'session_pins', 'session_settings', 'settings', 'terminals', 'turn_meta_live'])
    expect(db.prepare('SELECT * FROM session_settings').all()).toEqual([
      {
        session_id: 'a',
        permission_mode: 'plan',
        pre_plan_permission_mode: 'acceptEdits',
        model: 'opus',
        effort: 'high',
        turn_options_observed_at_ms: 10,
        context_usage_json: '{"totalTokens":1}',
        context_usage_updated_at_ms: 11,
        updated_at_ms: 12,
      },
    ])
    expect(db.prepare('SELECT session_id FROM session_pins').all()).toEqual([{ session_id: 'a' }])
    // The cache starts empty and is filled from the transcripts.
    expect(db.prepare('SELECT count(*) AS n FROM session_raw_transcript_lines').get()).toEqual({ n: 0 })
    db.close()

    const backup = new DatabaseSync(`${path}.pre-split`)
    expect(backup.prepare('PRAGMA user_version').get()).toEqual({ user_version: 49 })
    expect(backup.prepare('SELECT count(*) AS n FROM session_raw_transcript_lines').get()).toEqual({ n: 1 })
    backup.close()
  })

  it('is set up once when several processes open a new database at the same moment (daemon, cotta status)', async () => {
    const path = await databasePath()
    const loader = createRequire(import.meta.url).resolve('tsx')
    const script = `import { createCottaDatabase } from ${JSON.stringify(new URL('./database.ts', import.meta.url).href)}; createCottaDatabase(${JSON.stringify(path)}, { cache: false }).close(); process.stdout.write('ok')`
    const run = () =>
      promisify(execFile)(process.execPath, ['--import', loader, '--input-type=module', '-e', script], {
        env: { ...process.env, TSX_TSCONFIG_PATH: new URL('../tsconfig.dev.json', import.meta.url).pathname },
      })
    const results = await Promise.all([run(), run(), run(), run()])
    expect(results.map(({ stdout }) => stdout)).toEqual(['ok', 'ok', 'ok', 'ok'])
    const db = createCottaDatabase(path, { cache: false })
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    db.close()
  }, 30_000)

  it('adds the shim table to a version 50 database without splitting it again', async () => {
    const path = await databasePath()
    createCottaDatabase(path).close()
    const raw = new DatabaseSync(path)
    raw.exec("DROP TABLE live_runtimes; DROP TABLE terminals; PRAGMA user_version = 50; INSERT INTO session_pins VALUES ('kept', 1);")
    raw.close()
    const db = createCottaDatabase(path)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    expect(names(db, 'main', 'table')).toEqual(STATE_TABLES)
    expect(db.prepare('SELECT session_id FROM session_pins').all()).toEqual([{ session_id: 'kept' }])
    db.close()
    expect(existsSync(`${path}.pre-split`)).toBe(false)
  })

  it('adds the terminal table to a version 51 database, keeping the shim-held sessions', async () => {
    const path = await databasePath()
    createCottaDatabase(path).close()
    const raw = new DatabaseSync(path)
    raw.exec(
      "DROP TABLE terminals; PRAGMA user_version = 51; INSERT INTO live_runtimes (session_id, project_id, socket_path, permission_mode, background_tasks_json, started_at_ms, updated_at_ms) VALUES ('kept', 'p', '/s', 'default', '[]', 1, 1);",
    )
    raw.close()
    const db = createCottaDatabase(path)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    expect(names(db, 'main', 'table')).toEqual(STATE_TABLES)
    expect(db.prepare('SELECT session_id FROM live_runtimes').all()).toEqual([{ session_id: 'kept' }])
    db.close()
  })

  it('drops the trusted clients and pairing codes of a version 52 database, keeping its terminals', async () => {
    const path = await databasePath()
    createCottaDatabase(path).close()
    const raw = new DatabaseSync(path)
    raw.exec(`
      PRAGMA user_version = 52;
      CREATE TABLE trusted_clients (client_id TEXT); INSERT INTO trusted_clients VALUES ('gone');
      CREATE TABLE client_pairing_requests (code TEXT); CREATE TABLE direct_pair_codes (code TEXT);
      INSERT INTO terminals (id, cwd, socket_path, created_at_ms) VALUES ('${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}', '/', '/s', 1);
    `)
    raw.close()
    const db = createCottaDatabase(path)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    expect(names(db, 'main', 'table')).toEqual(STATE_TABLES)
    expect(db.prepare('SELECT count(*) AS n FROM terminals').get()).toEqual({ n: 1 })
    db.close()
  })

  it.each([
    [43, "CREATE TABLE session_index (session_id TEXT PRIMARY KEY, permission_mode TEXT); INSERT INTO session_index VALUES ('kept', 'plan');"],
    [45, "CREATE TABLE session_index (session_id TEXT PRIMARY KEY, pre_plan_permission_mode TEXT); INSERT INTO session_index VALUES ('kept', 'plan');"],
    [46, "CREATE TABLE request_receipts (kind TEXT, request_key TEXT); INSERT INTO request_receipts VALUES ('turn', 'kept');"],
    [47, "CREATE TABLE trusted_clients (client_id TEXT); INSERT INTO trusted_clients VALUES ('kept');"],
    [
      48,
      "CREATE TABLE settings (scope TEXT, key TEXT, value_json TEXT, updated_at_ms INTEGER, PRIMARY KEY (scope, key)); INSERT INTO settings VALUES ('secrets', 'sessionSecret', '\"s\"', 1); CREATE TABLE shares (token TEXT);",
    ],
  ])('migrates a version %s database to 53', async (version, sql) => {
    const path = await databasePath()
    oldDatabase(path, version, sql)
    const db = createCottaDatabase(path)
    expect(db.prepare('PRAGMA main.user_version').get()).toEqual({ user_version: 53 })
    // Each step adds what the versions after it introduced; the minimal databases here hold only what the test reads.
    expect(names(db, 'main', 'table')).toContain('session_settings')
    // Apps are admitted by account grants now: no trusted clients or pairing codes are kept.
    for (const gone of ['trusted_clients', 'client_pairing_requests', 'direct_pair_codes']) expect(names(db, 'main', 'table')).not.toContain(gone)
    if (version <= 45) expect(names(db, 'main', 'table')).toContain('request_receipts')
    expect(names(db, 'main', 'table')).not.toContain('session_index')
    expect(names(db, 'main', 'table')).not.toContain('shares')
    if (version === 43) expect(db.prepare('SELECT session_id, permission_mode FROM session_settings').all()).toEqual([{ session_id: 'kept', permission_mode: 'plan' }])
    if (version === 45) expect(db.prepare('SELECT session_id, pre_plan_permission_mode FROM session_settings').all()).toEqual([{ session_id: 'kept', pre_plan_permission_mode: 'plan' }])
    if (version === 46) expect(db.prepare('SELECT request_key FROM request_receipts').all()).toEqual([{ request_key: 'kept' }])
    if (version === 48) expect(db.prepare("SELECT key FROM settings WHERE scope = 'secrets'").all()).toEqual([])
    db.close()
  })

  it('stores one logical turn per transcript and allows completion later', async () => {
    const db = await database()
    const insert = db.prepare(insertTurn)
    insert.run('project', '/a/session.jsonl', 'session', 'user', 100, 0, 'cli', 100, 200, 200, 100, 100)
    insert.run('project', '/b/session.jsonl', 'session', 'user', 100, 0, 'cli', 100, 200, 200, 100, 100)

    db.prepare(`
      UPDATE turn_meta_transcript SET
        duration_uuid = ?, duration_parent_uuid = ?, duration_timestamp_ms = ?, duration_ms = ?,
        duration_message_count = ?, duration_line_no = ?, duration_byte_offset = ?, duration_byte_length = ?,
        duration_payload_json = ?, updated_at_ms = ?
      WHERE transcript_path = ? AND primary_user_uuid = ?
    `).run('duration', 'assistant', 150, 50, 2, 3, 150, 50, '{}', 150, '/a/session.jsonl', 'user')

    expect(db.prepare('SELECT transcript_path, duration_ms FROM turn_meta_transcript ORDER BY transcript_path').all()).toEqual([
      { transcript_path: '/a/session.jsonl', duration_ms: 50 },
      { transcript_path: '/b/session.jsonl', duration_ms: null },
    ])
    expect(() => insert.run('project', '/a/session.jsonl', 'session', 'user', 100, 0, 'cli', 100, 200, 200, 100, 100)).toThrow()
    db.close()
  })
})
