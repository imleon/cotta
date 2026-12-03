import type { DatabaseSync } from 'node:sqlite'
import type { PermissionMode } from '@cotta/shared'

/**
 * A session whose Claude Code runs under cotta-runner, as far as a later daemon needs to take it over: where the
 * runner listens, and what only the daemon knew (the turn in progress, background tasks). What Claude Code writes is
 * not here: the runner replays every line the daemon has not acknowledged.
 */
export type LiveRuntimeRecord = {
  sessionId: string
  projectId: string
  socketPath: string
  claudePid: number | null
  permissionMode: PermissionMode
  currentUserMessageUuid: string | null
  slashSubmissionUuid: string | null
  backgroundTasks: unknown[]
  startedAtMs: number
}

export class LiveRuntimeStore {
  constructor(private readonly db: DatabaseSync) {}

  save(record: LiveRuntimeRecord, now = Date.now()): void {
    this.db
      .prepare(`
      INSERT INTO live_runtimes (session_id, project_id, socket_path, claude_pid, permission_mode, current_user_message_uuid, slash_submission_uuid, background_tasks_json, started_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        project_id = excluded.project_id,
        socket_path = excluded.socket_path,
        claude_pid = excluded.claude_pid,
        permission_mode = excluded.permission_mode,
        current_user_message_uuid = excluded.current_user_message_uuid,
        slash_submission_uuid = excluded.slash_submission_uuid,
        background_tasks_json = excluded.background_tasks_json,
        started_at_ms = excluded.started_at_ms,
        updated_at_ms = excluded.updated_at_ms
    `)
      .run(
        record.sessionId,
        record.projectId,
        record.socketPath,
        record.claudePid,
        record.permissionMode,
        record.currentUserMessageUuid,
        record.slashSubmissionUuid,
        JSON.stringify(record.backgroundTasks),
        record.startedAtMs,
        now,
      )
  }

  /** Removes the record, only while it still names this runner (a newer runtime may have replaced it). */
  delete(sessionId: string, socketPath: string): void {
    this.db.prepare('DELETE FROM live_runtimes WHERE session_id = ? AND socket_path = ?').run(sessionId, socketPath)
  }

  list(): LiveRuntimeRecord[] {
    const rows = this.db.prepare('SELECT * FROM live_runtimes ORDER BY started_at_ms').all() as Array<{
      session_id: string
      project_id: string
      socket_path: string
      claude_pid: number | null
      permission_mode: PermissionMode
      current_user_message_uuid: string | null
      slash_submission_uuid: string | null
      background_tasks_json: string
      started_at_ms: number
    }>
    return rows.map((row) => ({
      sessionId: row.session_id,
      projectId: row.project_id,
      socketPath: row.socket_path,
      claudePid: row.claude_pid,
      permissionMode: row.permission_mode,
      currentUserMessageUuid: row.current_user_message_uuid,
      slashSubmissionUuid: row.slash_submission_uuid,
      backgroundTasks: JSON.parse(row.background_tasks_json) as unknown[],
      startedAtMs: row.started_at_ms,
    }))
  }
}
