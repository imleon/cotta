import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { databasePath } from './cotta-home.js'

/**
 * Cotta keeps two SQLite files side by side:
 * - the state database (`dbPath`, `cotta.sqlite`): what Cotta alone knows and must keep (settings, pins, trusted
 *   clients and pairing, request receipts, per-session settings, live turn results). Migrated with care.
 * - the cache database (`cache.sqlite`, attached as `cache`): the copy of Claude Code's transcripts and everything
 *   derived from them. Deleted and rebuilt from `~/.claude` whenever its schema changes; never migrated.
 * Queries use unqualified table names, which SQLite resolves across both.
 */
const STATE_SCHEMA_VERSION = 52
const CACHE_SCHEMA_VERSION = 1
/** After a checkpoint the WAL is cut back to this size instead of keeping its largest. */
const JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024

export function cacheDatabasePath(dbPath = databasePath()): string {
  return join(dirname(dbPath), 'cache.sqlite')
}

/**
 * Opens the state database and, unless `cache` is false, attaches the cache database (creating or rebuilding it).
 * Only the server opens the cache: a CLI command next to a running server of another version must not rebuild it.
 */
/**
 * Puts the database in WAL mode. Two processes opening a new database at once (the daemon starting, `cotta status`
 * from the App or the installer) both try to switch it, and SQLite refuses one at once ("database is locked", without
 * waiting, since waiting could deadlock): that one tries again shortly, by which time the switch is usually done.
 */
function useWal(db: DatabaseSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      return
    } catch (error) {
      if (attempt >= 100 || !/database is locked/.test(String((error as Error).message))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

export function createCottaDatabase(dbPath = databasePath(), options: { cache?: boolean } = {}): DatabaseSync {
  const inMemory = dbPath === ':memory:'
  if (!inMemory) mkdirSync(dirname(dbPath), { recursive: true })
  const withCache = options.cache ?? true
  if (withCache && !inMemory) prepareCacheDatabase(cacheDatabasePath(dbPath))
  const db = new DatabaseSync(dbPath)
  if (!inMemory) chmodSync(dbPath, 0o600)
  db.exec('PRAGMA busy_timeout = 5000;')
  useWal(db)
  db.exec(`
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};
  `)
  initializeStateSchema(db, dbPath)
  if (withCache) {
    if (inMemory) {
      // Tests: one in-memory database holds both.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_index'").get()) createCacheTables(db)
    } else {
      db.prepare('ATTACH DATABASE ? AS cache').run(cacheDatabasePath(dbPath))
      db.exec(`PRAGMA cache.synchronous = NORMAL; PRAGMA cache.journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`)
    }
  }
  return db
}

/** Creates the cache database, or deletes and recreates one from another schema version (it is all derived). */
function prepareCacheDatabase(path: string): void {
  let cache = new DatabaseSync(path)
  const version = Number((cache.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0)
  if (version === CACHE_SCHEMA_VERSION) {
    cache.close()
    return
  }
  if (version !== 0) {
    cache.close()
    for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true })
    cache = new DatabaseSync(path)
  }
  chmodSync(path, 0o600)
  try {
    cache.exec('PRAGMA journal_mode = WAL;')
    cache.exec('BEGIN')
    createCacheTables(cache)
    cache.exec(`PRAGMA user_version = ${CACHE_SCHEMA_VERSION};`)
    cache.exec('COMMIT')
  } finally {
    cache.close()
  }
}

function createCacheTables(db: DatabaseSync): void {
  createTurnMetaTranscriptTables(db)
  createSubagentTables(db)
  createTranscriptIndexTables(db)
  createRawTranscriptTables(db)
  createTokenUsageTables(db)
  createSessionSearchTables(db)
}

/** Tables that version 50 moved out of the state database into the cache database. */
const MOVED_TO_CACHE = [
  'turn_meta_transcript',
  'session_subagents',
  'project_index',
  'session_index',
  'session_raw_transcript_lines',
  'token_usage_stats',
  'session_search_fts',
  'session_search_documents',
  'session_search_state',
]

/**
 * Version 50 split the database: per-session settings move from `session_index` to `session_settings`, and the derived
 * tables leave (the cache database rebuilds them from the transcripts). The file before is kept beside it.
 */
function splitIntoStateDatabase(db: DatabaseSync): void {
  createSessionSettingsTables(db)
  const columns = new Set((db.prepare('PRAGMA table_info(session_index)').all() as Array<{ name: string }>).map((row) => row.name))
  if (columns.size > 0) {
    const pick = (name: string) => (columns.has(name) ? name : 'NULL')
    const settings = ['permission_mode', 'pre_plan_permission_mode', 'model', 'effort', 'turn_options_observed_at_ms', 'context_usage_json', 'context_usage_updated_at_ms']
    const present = settings.filter((name) => columns.has(name))
    if (present.length > 0)
      db.exec(`
        INSERT INTO session_settings (session_id, ${settings.join(', ')}, updated_at_ms)
        SELECT session_id, ${settings.map(pick).join(', ')}, ${columns.has('updated_at_ms') ? 'updated_at_ms' : '0'}
        FROM session_index
        WHERE ${present.map((name) => `${name} IS NOT NULL`).join(' OR ')}
      `)
  }
  for (const table of MOVED_TO_CACHE) db.exec(`DROP TABLE IF EXISTS ${table}`)
}

function createSettingsTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE settings (
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (scope, key)
    );
  `)
}

function createTurnMetaTranscriptTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE turn_meta_transcript (
      id INTEGER PRIMARY KEY,
      project_key TEXT NOT NULL,
      transcript_path TEXT NOT NULL,
      session_id TEXT NOT NULL,
      primary_user_uuid TEXT NOT NULL,
      primary_timestamp_ms INTEGER NOT NULL,
      primary_byte_offset INTEGER NOT NULL CHECK (primary_byte_offset >= 0),
      primary_entrypoint TEXT,
      away_summary TEXT,
      duration_uuid TEXT,
      duration_parent_uuid TEXT,
      duration_timestamp_ms INTEGER,
      duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
      duration_message_count INTEGER CHECK (duration_message_count IS NULL OR duration_message_count >= 0),
      duration_line_no INTEGER CHECK (duration_line_no IS NULL OR duration_line_no >= 1),
      duration_byte_offset INTEGER CHECK (duration_byte_offset IS NULL OR duration_byte_offset >= 0),
      duration_byte_length INTEGER CHECK (duration_byte_length IS NULL OR duration_byte_length > 0),
      duration_is_sidechain INTEGER CHECK (duration_is_sidechain IS NULL OR duration_is_sidechain IN (0, 1)),
      duration_is_meta INTEGER CHECK (duration_is_meta IS NULL OR duration_is_meta IN (0, 1)),
      duration_user_type TEXT,
      duration_entrypoint TEXT,
      duration_cwd TEXT,
      duration_version TEXT,
      duration_git_branch TEXT,
      duration_slug TEXT,
      duration_pending_background_agent_count INTEGER CHECK (duration_pending_background_agent_count IS NULL OR duration_pending_background_agent_count >= 0),
      duration_session_kind TEXT,
      duration_forked_from_json TEXT CHECK (duration_forked_from_json IS NULL OR json_valid(duration_forked_from_json)),
      duration_pending_workflow_count INTEGER CHECK (duration_pending_workflow_count IS NULL OR duration_pending_workflow_count >= 0),
      duration_payload_json TEXT CHECK (duration_payload_json IS NULL OR json_valid(duration_payload_json)),
      file_mtime_ms INTEGER NOT NULL CHECK (file_mtime_ms >= 0),
      file_size INTEGER NOT NULL CHECK (file_size >= 0),
      scan_byte_offset INTEGER NOT NULL CHECK (scan_byte_offset >= 0),
      scan_line_no INTEGER NOT NULL DEFAULT 0 CHECK (scan_line_no >= 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
      UNIQUE (transcript_path, primary_user_uuid)
    );
    CREATE INDEX turn_meta_transcript_by_session_time
      ON turn_meta_transcript(project_key, session_id, primary_timestamp_ms);
    CREATE INDEX turn_meta_transcript_by_time_session
      ON turn_meta_transcript(primary_timestamp_ms, session_id);
    CREATE INDEX turn_meta_transcript_by_path_offset
      ON turn_meta_transcript(transcript_path, scan_byte_offset);
    CREATE UNIQUE INDEX turn_meta_transcript_by_duration_uuid
      ON turn_meta_transcript(transcript_path, duration_uuid)
      WHERE duration_uuid IS NOT NULL;
    CREATE INDEX turn_meta_transcript_by_session_offset
      ON turn_meta_transcript(session_id, transcript_path, primary_byte_offset);
    CREATE INDEX turn_meta_transcript_by_session_uuid
      ON turn_meta_transcript(session_id, transcript_path, primary_user_uuid);
  `)
}

function createTurnMetaLiveTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE turn_meta_live (
      session_id TEXT NOT NULL,
      primary_user_uuid TEXT NOT NULL,
      result_uuid TEXT NOT NULL,
      result_subtype TEXT NOT NULL,
      is_error INTEGER NOT NULL CHECK (is_error IN (0, 1)),
      terminal_reason TEXT,
      duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
      duration_api_ms INTEGER CHECK (duration_api_ms IS NULL OR duration_api_ms >= 0),
      result_recorded_at_ms INTEGER NOT NULL CHECK (result_recorded_at_ms >= 0),
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (session_id, primary_user_uuid),
      UNIQUE (session_id, result_uuid)
    );
  `)
}

function createSessionPinTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session_pins (
      session_id TEXT PRIMARY KEY,
      pinned_at_ms INTEGER NOT NULL CHECK (pinned_at_ms >= 0)
    );
    CREATE INDEX session_pins_by_time
      ON session_pins(pinned_at_ms DESC, session_id);
  `)
}

/** Per-session choices Cotta keeps (not derived from transcripts): turn options and the last known context usage. */
function createSessionSettingsTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session_settings (
      session_id TEXT PRIMARY KEY,
      permission_mode TEXT,
      pre_plan_permission_mode TEXT,
      model TEXT,
      effort TEXT,
      turn_options_observed_at_ms INTEGER CHECK (turn_options_observed_at_ms IS NULL OR turn_options_observed_at_ms >= 0),
      context_usage_json TEXT CHECK (context_usage_json IS NULL OR json_valid(context_usage_json)),
      context_usage_updated_at_ms INTEGER CHECK (context_usage_updated_at_ms IS NULL OR context_usage_updated_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    );
  `)
}

/** Sessions whose Claude Code runs under cotta-shim (live-runtime-store.ts). */
function createLiveRuntimeTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE live_runtimes (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      socket_path TEXT NOT NULL,
      claude_pid INTEGER,
      permission_mode TEXT NOT NULL,
      current_user_message_uuid TEXT,
      slash_submission_uuid TEXT,
      background_tasks_json TEXT NOT NULL CHECK (json_valid(background_tasks_json)),
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    );
  `)
}

/** Terminals held by cotta-shim (terminal-store.ts), so a later daemon takes them over. */
function createTerminalTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE terminals (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      socket_path TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
    );
  `)
}

function createSubagentTables(db: DatabaseSync): void {
  db.exec(`

    CREATE TABLE session_subagents (
      session_id TEXT NOT NULL,
      subagent_id TEXT NOT NULL,
      owner_turn_id TEXT,
      is_root INTEGER NOT NULL DEFAULT 0 CHECK (is_root IN (0, 1)),
      parent_agent_id TEXT,
      agent_type TEXT,
      name TEXT,
      description TEXT,
      model TEXT,
      meta_path TEXT,
      meta_file_size INTEGER CHECK (meta_file_size IS NULL OR meta_file_size >= 0),
      meta_file_mtime_ms INTEGER CHECK (meta_file_mtime_ms IS NULL OR meta_file_mtime_ms >= 0),
      transcript_path TEXT,
      transcript_file_size INTEGER CHECK (transcript_file_size IS NULL OR transcript_file_size >= 0),
      transcript_file_mtime_ms INTEGER CHECK (transcript_file_mtime_ms IS NULL OR transcript_file_mtime_ms >= 0),
      usage_transcript_path TEXT,
      usage_parsed_byte_offset INTEGER NOT NULL DEFAULT 0 CHECK (usage_parsed_byte_offset >= 0),
      usage_file_mtime_ms INTEGER CHECK (usage_file_mtime_ms IS NULL OR usage_file_mtime_ms >= 0),
      observed_at_ms INTEGER NOT NULL CHECK (observed_at_ms >= 0),
      meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
      PRIMARY KEY (session_id, subagent_id)
    );
    CREATE INDEX session_subagents_by_session_turn
      ON session_subagents(session_id, owner_turn_id, is_root);
    CREATE INDEX session_subagents_by_session_parent
      ON session_subagents(session_id, parent_agent_id);
  `)
}

function createTranscriptIndexTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE project_index (
      project_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL UNIQUE,
      last_activity_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    );

    CREATE TABLE session_index (
      session_id TEXT PRIMARY KEY,
      current_project_id TEXT,
      current_cwd TEXT,
      transcript_path TEXT,
      file_size INTEGER CHECK (file_size IS NULL OR file_size >= 0),
      file_mtime_ms INTEGER CHECK (file_mtime_ms IS NULL OR file_mtime_ms >= 0),
      last_visible_message_at_ms INTEGER CHECK (last_visible_message_at_ms IS NULL OR last_visible_message_at_ms >= 0),
      custom_title TEXT,
      ai_title TEXT,
      last_prompt TEXT,
      summary_hint TEXT,
      first_prompt TEXT,
      first_prompt_locked INTEGER CHECK (first_prompt_locked IS NULL OR first_prompt_locked IN (0, 1)),
      command_fallback TEXT,
      git_branch TEXT,
      is_sidechain INTEGER CHECK (is_sidechain IS NULL OR is_sidechain IN (0, 1)),
      entrypoint TEXT,
      session_kind TEXT,
      task_snapshot_json TEXT CHECK (task_snapshot_json IS NULL OR json_valid(task_snapshot_json)),
      task_snapshot_version TEXT,
      task_snapshot_updated_at_ms INTEGER CHECK (task_snapshot_updated_at_ms IS NULL OR task_snapshot_updated_at_ms >= 0),
      is_valid_session_id INTEGER NOT NULL DEFAULT 0 CHECK (is_valid_session_id IN (0, 1)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      CHECK ((current_project_id IS NULL) = (current_cwd IS NULL))
    );
    CREATE INDEX project_index_by_activity
      ON project_index(last_activity_at_ms DESC, project_id);
    CREATE INDEX session_index_by_project
      ON session_index(current_project_id, session_id);
    CREATE INDEX session_index_by_project_activity
      ON session_index(current_project_id, COALESCE(last_visible_message_at_ms, file_mtime_ms) DESC, session_id);
  `)
}

function createRawTranscriptTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session_raw_transcript_lines (
      session_id TEXT NOT NULL,
      byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
      byte_length INTEGER NOT NULL CHECK (byte_length > 0),
      line_no INTEGER NOT NULL CHECK (line_no >= 1),
      uuid TEXT,
      type TEXT,
      timestamp_ms INTEGER,
      parent_uuid TEXT,
      is_sidechain INTEGER CHECK (is_sidechain IS NULL OR is_sidechain IN (0, 1)),
      user_type TEXT,
      entrypoint TEXT,
      cwd TEXT,
      version TEXT,
      git_branch TEXT,
      owner_turn_id TEXT,
      raw_json TEXT NOT NULL CHECK (json_valid(raw_json)),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      PRIMARY KEY (session_id, byte_offset)
    );
    CREATE INDEX session_raw_transcript_lines_by_uuid
      ON session_raw_transcript_lines(session_id, uuid);
    CREATE INDEX session_raw_transcript_lines_by_session_line
      ON session_raw_transcript_lines(session_id, line_no);
    CREATE INDEX session_raw_transcript_lines_by_owner
      ON session_raw_transcript_lines(session_id, owner_turn_id, byte_offset);
  `)
}

function createTokenUsageTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE token_usage_stats (
      transcript_path TEXT NOT NULL,
      response_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      is_subagent INTEGER NOT NULL CHECK (is_subagent IN (0, 1)),
      timestamp_ms INTEGER NOT NULL CHECK (timestamp_ms >= 0),
      model TEXT,
      input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
      cache_creation_input_tokens INTEGER NOT NULL CHECK (cache_creation_input_tokens >= 0),
      cache_read_input_tokens INTEGER NOT NULL CHECK (cache_read_input_tokens >= 0),
      output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
      total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
      PRIMARY KEY (transcript_path, response_key)
    );
    CREATE INDEX token_usage_stats_by_time ON token_usage_stats(timestamp_ms);
    CREATE INDEX token_usage_stats_by_response ON token_usage_stats(response_key);
  `)
}

/**
 * Version 49 removed Lark bots, sharing and the browser (GitHub) sign-in: their tables and stored secrets go. The code
 * is kept at the git tag `archive/lark-web-share`.
 */
function dropRemovedFeatures(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS remote_bot_projects;
    DROP TABLE IF EXISTS remote_bots;
    DROP TABLE IF EXISTS shares;
    DROP TABLE IF EXISTS auth_sessions;
  `)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()) return
  db.exec(`
    DELETE FROM settings WHERE scope = 'secrets' AND key IN ('sessionSecret', 'githubAllowedUsers', 'detailTokenKey');
    DELETE FROM settings WHERE scope = 'global' AND key = 'publicBaseUrl';
  `)
}

function createSessionSearchTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE session_search_documents (
      doc_id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      field TEXT NOT NULL CHECK (field IN ('title', 'sessionId', 'cwd', 'gitBranch', 'user', 'assistant')),
      owner_turn_id TEXT,
      message_uuid TEXT,
      content_block_index INTEGER CHECK (content_block_index IS NULL OR content_block_index >= 0),
      message_timestamp_ms INTEGER CHECK (message_timestamp_ms IS NULL OR message_timestamp_ms >= 0),
      logical_message_id TEXT,
      content TEXT NOT NULL,
      folded_content TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      UNIQUE (session_id, field, logical_message_id, content_block_index)
    );
    CREATE INDEX session_search_documents_by_session ON session_search_documents(session_id, field, message_timestamp_ms, doc_id);

    CREATE TABLE session_search_state (
      session_id TEXT PRIMARY KEY,
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    );

    CREATE VIRTUAL TABLE session_search_fts USING fts5(
      content,
      content='session_search_documents',
      content_rowid='doc_id',
      tokenize='trigram'
    );

    CREATE TRIGGER session_search_documents_ai AFTER INSERT ON session_search_documents BEGIN
      INSERT INTO session_search_fts(rowid, content) VALUES (new.doc_id, new.content);
    END;
    CREATE TRIGGER session_search_documents_ad AFTER DELETE ON session_search_documents BEGIN
      INSERT INTO session_search_fts(session_search_fts, rowid, content) VALUES('delete', old.doc_id, old.content);
    END;
    CREATE TRIGGER session_search_documents_au AFTER UPDATE ON session_search_documents BEGIN
      INSERT INTO session_search_fts(session_search_fts, rowid, content) VALUES('delete', old.doc_id, old.content);
      INSERT INTO session_search_fts(rowid, content) VALUES (new.doc_id, new.content);
    END;
  `)
}

/** Durable write receipts for idempotent client requests (turn submit, permission and question answers); pruned after a retention window. */
function createRequestReceiptTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE request_receipts (
      kind TEXT NOT NULL CHECK (kind IN ('turn', 'permission', 'question')),
      request_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      result_json TEXT NOT NULL CHECK (json_valid(result_json)),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      PRIMARY KEY (kind, request_key)
    );
    CREATE INDEX request_receipts_by_created ON request_receipts(created_at_ms);
  `)
}

/** The daemon's trusted clients (its `authorized_keys`) and pairing requests awaiting approval on this machine. */
function createTrustedClientTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE trusted_clients (
      client_id TEXT PRIMARY KEY,
      public_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
      approval_method TEXT NOT NULL CHECK (approval_method IN ('local')),
      approved_at_ms INTEGER NOT NULL CHECK (approved_at_ms >= 0),
      revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= approved_at_ms)
    );

    CREATE TABLE client_pairing_requests (
      code TEXT PRIMARY KEY,
      public_key TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
      approved_at_ms INTEGER CHECK (approved_at_ms IS NULL OR approved_at_ms >= created_at_ms)
    );
    CREATE INDEX client_pairing_requests_by_key ON client_pairing_requests(public_key);
  `)
}

/** One-time codes for direct connections, put there by `cotta connect --pair` and used once by the client that made them. */
function createDirectPairTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE direct_pair_codes (
      code TEXT PRIMARY KEY,
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > created_at_ms),
      used_at_ms INTEGER CHECK (used_at_ms IS NULL OR used_at_ms >= created_at_ms),
      client_id TEXT
    );
  `)
}

function userVersion(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0)
}

function initializeStateSchema(db: DatabaseSync, dbPath: string): void {
  let version = userVersion(db)
  if (version === STATE_SCHEMA_VERSION) return
  if (version !== 0 && (version < 43 || version > STATE_SCHEMA_VERSION))
    throw new Error(
      `Unsupported Cotta database schema version ${version}; preserve the database and apply a one-time transactional migration to version ${STATE_SCHEMA_VERSION} based on the actual DDL differences`,
    )
  // Before 50 the state and the transcript cache shared one file; splitting them is the one large migration.
  const migrating = version !== 0 && version < 50
  // A copy of the database as it was, before the split, for the user to fall back on; never removed by Cotta.
  const backup = `${dbPath}.pre-split`
  if (migrating && dbPath !== ':memory:' && !existsSync(backup)) {
    db.prepare('VACUUM INTO ?').run(backup)
    // It holds what the database holds (trusted clients, settings): as private as the database itself.
    chmodSync(backup, 0o600)
  }

  // Another process (the daemon starting, `cotta status` from the App or the installer) may be setting the schema up
  // at the same moment: take the write lock first, then read the version again under it.
  db.exec('BEGIN IMMEDIATE')
  try {
    version = userVersion(db)
    if (version === STATE_SCHEMA_VERSION) {
      db.exec('COMMIT')
      return
    }
    if (version === 0) {
      createSettingsTables(db)
      createTurnMetaLiveTables(db)
      createSessionPinTables(db)
      createSessionSettingsTables(db)
      createRequestReceiptTables(db)
      createTrustedClientTables(db)
      createDirectPairTables(db)
      createLiveRuntimeTables(db)
      createTerminalTables(db)
    } else {
      if (version <= 45) createRequestReceiptTables(db)
      if (version <= 46) createTrustedClientTables(db)
      if (version <= 47) createDirectPairTables(db)
      if (version <= 48) dropRemovedFeatures(db)
      if (version < 50) splitIntoStateDatabase(db)
      if (version <= 50) createLiveRuntimeTables(db)
      createTerminalTables(db)
    }
    db.exec(`PRAGMA user_version = ${STATE_SCHEMA_VERSION};`)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  // The derived tables left a large free area behind.
  if (migrating) db.exec('VACUUM')
}
