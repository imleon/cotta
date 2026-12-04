import { stat } from 'node:fs/promises'
import { appSettingsUpdateSchema, COMPOSER_TURN_BODY_MAX_BYTES, interruptTurnRequestSchema, projectSessionsQuerySchema, type SessionRawTranscriptLine } from '@cotta/shared'
import { isRecord, toolResultValue } from '@cotta/shared/timeline'
import {
  createSessionRequestV2Schema,
  createTurnRequestV2Schema,
  type HealthV2,
  type MachineEventV2,
  type MachineInfoV2,
  permissionDecisionV2Schema,
  projectTurnV2,
  questionDecisionV2Schema,
  type SessionEventV2,
  type SessionTimelineV2,
  sessionPatchV2Schema,
} from '@cotta/shared/v2'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { ClaudeCliReadiness } from '../claude-cli/readiness.js'
import { cottaGitCommit, cottaVersion } from '../cotta-home.js'
import { listDirectory } from '../directory-routes.js'
import type { IndexChangeNotifier } from '../index-change-notifier.js'
import { ListCursorError } from '../list-cursor.js'
import { type MachineUpdater, updateRequestSchema } from '../machine-update.js'
import { ProjectReadModelError, readProjectSession, readProjectSessions } from '../project-read-model.js'
import { querySessionWindows } from '../routes/project-list-routes.js'
import { createSseHeartbeat, locateSession, parseCursor, parseLimit } from '../routes/project-routes-shared.js'
import { modelCatalog, updateSettings } from '../routes/project-settings-routes.js'
import {
  createTurnOptionsUpdater,
  deleteSession,
  ensureRuntime,
  renameSession,
  respondToPermission,
  respondToQuestion,
  restartRuntime,
  setSessionPinned,
  startTurn,
} from '../routes/session-operations.js'
import { readCompleteTranscriptLines } from '../session-raw-transcript-cache.js'
import { projectSubagentTranscript } from '../subagent-transcript.js'
import { turnSubmissionStatus } from '../submit-turn.js'
import { readSettings } from '../turn-options.js'
import { ApiError, parseBody, v2Error, v2Handle } from './api-error.js'
import type { SessionEventHubs } from './session-events.js'
import { projectTurns, readSessionStateV2, readTranscriptPage, type SessionViewInput } from './session-view.js'

/** Route versions this daemon serves: `/api/*` (1) and `/api/v2/*` (2). */
export const API_VERSIONS = [1, 2]

export type V2RoutesInput = {
  view: SessionViewInput
  hubs: SessionEventHubs
  claudeCli: Pick<ClaudeCliReadiness, 'status' | 'recheck'>
  updater: MachineUpdater
  notifier?: Pick<IndexChangeNotifier, 'subscribe' | 'versionSnapshot'>
}

const turnBodyLimit = bodyLimit({
  maxSize: COMPOSER_TURN_BODY_MAX_BYTES,
  onError: () => new Response(JSON.stringify({ error: { code: 'turn_request_too_large', message: 'turn request too large' } }), { status: 413 }),
})
const version = cottaVersion()
const commit = cottaGitCommit()

function page<T>(items: T[], hasMore: boolean, nextCursor: string | null) {
  return { items, ...(hasMore && nextCursor ? { nextCursor } : {}) }
}

function cursorErrors(error: unknown): never {
  if (error instanceof ListCursorError) throw error.code === 'stale' ? new ApiError(409, 'pagination_cursor_stale') : new ApiError(400, 'invalid_cursor')
  if (error instanceof ProjectReadModelError && error.code === 'project_not_found') throw new ApiError(404, 'project_not_found')
  throw error
}

function sessionProjectId(input: SessionViewInput, sessionId: string): string {
  const projectId = locateSession(input, sessionId)?.currentProjectId
  if (!projectId) throw new ApiError(404, 'session_not_found')
  return projectId
}

function sse(c: Context, start: (send: (event: unknown, id?: number) => boolean) => () => void): Response {
  let cleanup = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let stop = () => {}
      const heartbeat = createSseHeartbeat(controller, c.req.raw.signal, () => stop())
      cleanup = heartbeat.cleanup
      const send = (event: unknown, id?: number) => heartbeat.enqueue(`${id === undefined ? '' : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`)
      if (heartbeat.enqueue(': connected\n\n')) stop = start(send)
    },
    cancel() {
      cleanup()
    },
  })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } })
}

/** The raw transcript lines holding a message, from the session or (with `agentId`) one of its subagents. */
async function messageLines(input: SessionViewInput, sessionId: string, uuid: string, agentId: string | undefined): Promise<unknown[]> {
  if (!agentId) {
    const lines: SessionRawTranscriptLine[] = input.rawTranscriptCache?.loadRawLinesByUuid(sessionId, uuid) ?? []
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line.raw_json) as unknown]
      } catch {
        return []
      }
    })
  }
  const path = input.subagentStore?.get(sessionId, agentId)?.transcriptPath
  if (!path) return []
  const info = await stat(path)
  return (await readCompleteTranscriptLines(path, 0, info.size)).filter((line) => line.value.uuid === uuid).map((line) => line.value)
}

function contentOf(message: unknown): unknown[] {
  return isRecord(message) && isRecord(message.message) && Array.isArray(message.message.content) ? message.message.content : []
}

/**
 * An image a timeline block refers to (ImageRef.imageId): `<message uuid>:image:<index>` for one the user sent, or
 * `<message uuid>:tool_result:<index>:<part>` for one inside a tool result.
 */
async function readImage(input: SessionViewInput, sessionId: string, imageId: string, agentId: string | undefined): Promise<{ mediaType: string; bytes: Buffer }> {
  const match = /^(.+):(?:image:(\d+)|tool_result:(\d+):(\d+))$/.exec(imageId)
  if (!match) throw new ApiError(400, 'invalid_image_id')
  const [, uuid, imageIndex, resultIndex, partIndex] = match
  for (const message of await messageLines(input, sessionId, uuid!, agentId)) {
    const content = contentOf(message)
    let block = content[Number(imageIndex ?? resultIndex)]
    if (resultIndex !== undefined) {
      const parts = isRecord(block) && Array.isArray(block.content) ? block.content : []
      block = parts[Number(partIndex)]
    }
    if (isRecord(block) && block.type === 'image' && isRecord(block.source) && block.source.type === 'base64' && typeof block.source.data === 'string')
      return { mediaType: typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png', bytes: Buffer.from(block.source.data, 'base64') }
  }
  throw new ApiError(404, 'image_not_found')
}

/** The whole text of a tool call's result (the timeline cuts long ones); `blockId` is the tool use id. */
async function readToolResult(input: SessionViewInput, sessionId: string, turnId: string, toolUseId: string): Promise<{ text: string; isError?: boolean }> {
  for (const line of input.rawTranscriptCache?.loadRawLinesForTurn(sessionId, turnId) ?? []) {
    let message: unknown
    try {
      message = JSON.parse(line.raw_json)
    } catch {
      continue
    }
    for (const block of contentOf(message)) {
      if (!isRecord(block) || block.type !== 'tool_result' || block.tool_use_id !== toolUseId) continue
      const value = toolResultValue({ id: '', kind: 'tool.result', sourceEventIds: [], data: block })
      const text = typeof value === 'string' ? value : Array.isArray(value) ? value.flatMap((part) => (isRecord(part) && typeof part.text === 'string' ? [part.text] : [])).join('\n') : ''
      return { text, ...(block.is_error === true ? { isError: true } : {}) }
    }
  }
  throw new ApiError(404, 'tool_result_not_found')
}

function machineEvents(event: Parameters<Parameters<IndexChangeNotifier['subscribe']>[0]>[0]): MachineEventV2[] {
  const events: MachineEventV2[] = []
  if (event.projectVersions.length === 0 && event.sessionVersions.length === 0 && event.subagentVersions.length === 0 && event.sessionChanges.length === 0) events.push({ type: 'projects_changed' })
  for (const { projectId } of event.projectVersions) events.push({ type: 'project_changed', projectId })
  for (const change of event.sessionChanges) events.push({ type: change.kind === 'removed' ? 'session_removed' : 'session_changed', projectId: change.projectId, sessionId: change.sessionId })
  for (const { projectId, sessionId } of event.sessionVersions) events.push({ type: 'session_changed', projectId, sessionId })
  for (const { projectId, sessionId } of event.subagentVersions) events.push({ type: 'subagents_changed', projectId, sessionId })
  return events
}

/** Machine API v2 (`/api/v2/*`; auth routes are ClientAuthenticator's). See docs/next-generation/daemon-api.md. */
export function registerV2Routes(app: Hono, input: V2RoutesInput): void {
  const { view, hubs } = input
  const updateTurnOptions = createTurnOptionsUpdater(view)

  // ---- machine -------------------------------------------------------------------------------------------------

  app.get('/api/v2/machine/health', (c) => c.json({ ok: true, version, apiVersions: API_VERSIONS } satisfies HealthV2))

  app.get('/api/v2/machine/info', (c) =>
    v2Handle(c, 'machine:info', async () =>
      c.json({
        version,
        commit,
        apiVersions: API_VERSIONS,
        uptimeSeconds: Math.floor(process.uptime()),
        claudeCli: await input.claudeCli.status(),
        updateInProgress: input.updater.inProgress(),
      } satisfies MachineInfoV2),
    ),
  )

  app.post('/api/v2/machine/cli/recheck', (c) => v2Handle(c, 'machine:cli-recheck', async () => c.json(await input.claudeCli.recheck())))

  app.post('/api/v2/machine/update', (c) =>
    v2Handle(c, 'machine:update', async () => {
      const body = await parseBody(c, updateRequestSchema, 'invalid_version')
      const started = input.updater.start(body.version)
      if (!started.ok) throw new ApiError(409, started.error)
      return c.json({ status: 'started', version: body.version }, 202)
    }),
  )

  app.get('/api/v2/machine/update', (c) => c.json({ inProgress: input.updater.inProgress(), log: input.updater.log() }))

  app.get('/api/v2/machine/settings', (c) => c.json(readSettings(view.settingsStore)))

  app.patch('/api/v2/machine/settings', (c) =>
    v2Handle(c, 'machine:settings', async () => {
      updateSettings(view, await parseBody(c, appSettingsUpdateSchema, 'invalid_settings_update'))
      return c.json(readSettings(view.settingsStore))
    }),
  )

  app.get('/api/v2/machine/models', (c) => v2Handle(c, 'machine:models', async () => c.json(await modelCatalog(view, c.req.query('projectId')))))

  app.post('/api/v2/machine/models/refresh', (c) => v2Handle(c, 'machine:models-refresh', async () => c.json(await modelCatalog(view, c.req.query('projectId'), true))))

  app.get('/api/v2/machine/directories', (c) =>
    v2Handle(c, 'machine:directories', async () => {
      const listing = await listDirectory(c.req.query('path') || undefined)
      if ('error' in listing) throw new ApiError(listing.error === 'invalid_path' ? 400 : 404, listing.error)
      return c.json(listing)
    }),
  )

  // ---- projects ------------------------------------------------------------------------------------------------

  app.get('/api/v2/projects', (c) =>
    v2Handle(c, 'projects:list', async () => {
      try {
        const result = await view.claudeCodeApi.listProjects({ limit: parseLimit(c.req.query('limit'), 20), cursor: parseCursor(c.req.query('cursor')) })
        return c.json(page(result.projects, result.hasMore, result.nextCursor))
      } catch (error) {
        cursorErrors(error)
      }
    }),
  )

  app.get('/api/v2/projects/:projectId/sessions', (c) =>
    v2Handle(c, 'projects:sessions', async () => {
      const projectId = c.req.param('projectId')
      if (c.req.query('pinnedOnly') === 'true') {
        if (!view.sessionPinStore) throw new ApiError(503, 'session_pins_unavailable')
        const sessions = view.sessionPinStore
          .listPins()
          .filter((pin) => pin.projectId === projectId)
          .flatMap((pin) => {
            const session = readProjectSession(view, projectId, pin.sessionId)
            return session ? [session] : []
          })
        return c.json({ items: sessions })
      }
      try {
        const result = await readProjectSessions(view, { projectId, limit: parseLimit(c.req.query('limit'), 10), cursor: parseCursor(c.req.query('cursor')) })
        return c.json({ ...page(result.sessions, result.hasMore, result.nextCursor), project: result.project })
      } catch (error) {
        cursorErrors(error)
      }
    }),
  )

  app.post('/api/v2/projects/:projectId/sessions', turnBodyLimit, (c) =>
    v2Handle(c, 'sessions:create', async () => {
      const body = await parseBody(c, createSessionRequestV2Schema, 'invalid_turn_request')
      if (!body.sessionId) throw new ApiError(400, 'session_id_required')
      return c.json(await startTurn(view, { projectId: c.req.param('projectId'), sessionId: body.sessionId, resume: false }, body), 202)
    }),
  )

  // ---- sessions ------------------------------------------------------------------------------------------------

  app.post('/api/v2/sessions/batch-query', (c) =>
    v2Handle(c, 'sessions:batch-query', async () => c.json(await querySessionWindows(view, await parseBody(c, projectSessionsQuerySchema, 'invalid_sessions_query')))),
  )

  app.get('/api/v2/sessions/:sessionId', (c) =>
    v2Handle(c, 'sessions:get', async () => {
      const sessionId = c.req.param('sessionId')
      const session = readProjectSession(view, sessionProjectId(view, sessionId), sessionId)
      if (!session) throw new ApiError(404, 'session_not_found')
      return c.json({ session, state: await readSessionStateV2(view, sessionId) })
    }),
  )

  app.patch('/api/v2/sessions/:sessionId', (c) =>
    v2Handle(c, 'sessions:patch', async () => {
      const sessionId = c.req.param('sessionId')
      const projectId = sessionProjectId(view, sessionId)
      const body = await parseBody(c, sessionPatchV2Schema, 'invalid_session_update')
      if (body.title !== undefined) await renameSession(view, projectId, sessionId, body.title)
      if (body.pinned !== undefined) setSessionPinned(view, sessionId, body.pinned)
      if (body.permissionMode !== undefined || body.model !== undefined)
        await updateTurnOptions(sessionId, {
          ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}),
          ...(body.model !== undefined ? { model: body.model, effort: body.effort ?? null } : {}),
        })
      const session = readProjectSession(view, projectId, sessionId)
      if (!session) throw new ApiError(404, 'session_not_found')
      return c.json({ session, state: await readSessionStateV2(view, sessionId) })
    }),
  )

  app.delete('/api/v2/sessions/:sessionId', (c) =>
    v2Handle(c, 'sessions:delete', async () => {
      const sessionId = c.req.param('sessionId')
      await deleteSession(view, sessionProjectId(view, sessionId), sessionId)
      hubs.hub(sessionId).reset()
      return c.json({ ok: true })
    }),
  )

  app.get('/api/v2/sessions/:sessionId/timeline', (c) =>
    v2Handle(c, 'sessions:timeline', async () => {
      const sessionId = c.req.param('sessionId')
      const limit = parseLimit(c.req.query('limit'), 20)
      const before = parseCursor(c.req.query('before'))
      sessionProjectId(view, sessionId)
      if (before) {
        const older = await readTranscriptPage(view, sessionId, { limit, before })
        const hub = hubs.hub(sessionId)
        return c.json({
          sessionId,
          seq: hub.snapshot().seq,
          turns: projectTurns(view, sessionId, older.turns, older.state, false),
          state: older.state,
          ...(older.nextCursor ? { nextCursor: older.nextCursor } : {}),
        } satisfies SessionTimelineV2)
      }
      // The newest page agrees with the event stream at `seq`: its tail is the hub's snapshot, so a client that
      // subscribes after `seq` neither misses a change nor applies one twice.
      const hub = hubs.hub(sessionId)
      await hub.sync()
      const snapshot = hub.snapshot()
      const newest = await readTranscriptPage(view, sessionId, { limit, before: null })
      const tail = new Map(snapshot.turns.map((turn) => [turn.turnId, turn]))
      const older = projectTurns(view, sessionId, newest.turns, newest.state, false).filter((turn) => !tail.has(turn.turnId))
      return c.json({
        sessionId,
        seq: snapshot.seq,
        turns: [...older, ...snapshot.turns],
        state: snapshot.state ?? newest.state,
        ...(newest.nextCursor ? { nextCursor: newest.nextCursor } : {}),
      } satisfies SessionTimelineV2)
    }),
  )

  app.get('/api/v2/sessions/:sessionId/events', (c) => {
    const sessionId = c.req.param('sessionId')
    if (!locateSession(view, sessionId)?.currentProjectId) return v2Error(c, 404, 'session_not_found')
    const after = c.req.header('Last-Event-ID') ?? c.req.query('after')
    const afterSeq = after && /^\d+$/.test(after) ? Number(after) : null
    const hub = hubs.hub(sessionId)
    return sse(c, (send) => {
      const unsubscribe = hub.subscribe((event: SessionEventV2) => {
        send(event, event.seq)
      }, afterSeq)
      hub.signal('transcript')
      return unsubscribe
    })
  })

  app.post('/api/v2/sessions/:sessionId/turns', turnBodyLimit, (c) =>
    v2Handle(c, 'turns:create', async () => {
      const sessionId = c.req.param('sessionId')
      const body = await parseBody(c, createTurnRequestV2Schema, 'invalid_turn_request')
      if (body.sessionId && body.sessionId !== sessionId) throw new ApiError(400, 'session_id_mismatch')
      return c.json(await startTurn(view, { projectId: '', sessionId, resume: true }, body), 202)
    }),
  )

  app.get('/api/v2/sessions/:sessionId/turns/:turnId', (c) => v2Handle(c, 'turns:status', () => c.json(turnSubmissionStatus(view, c.req.param('sessionId'), c.req.param('turnId')))))

  app.post('/api/v2/sessions/:sessionId/permissions/:requestId', (c) =>
    v2Handle(c, 'sessions:permission', async () =>
      c.json({ ok: true, ...respondToPermission(view, c.req.param('sessionId'), c.req.param('requestId'), await parseBody(c, permissionDecisionV2Schema, 'invalid_permission_decision')) }),
    ),
  )

  app.post('/api/v2/sessions/:sessionId/questions/:requestId', (c) =>
    v2Handle(c, 'sessions:question', async () =>
      c.json({ ok: true, ...respondToQuestion(view, c.req.param('sessionId'), c.req.param('requestId'), await parseBody(c, questionDecisionV2Schema, 'invalid_question_decision')) }),
    ),
  )

  app.post('/api/v2/sessions/:sessionId/interrupt', (c) =>
    v2Handle(c, 'sessions:interrupt', async () => {
      const raw = (await c.req.text()).trim()
      let body: unknown = {}
      try {
        body = raw ? JSON.parse(raw) : {}
      } catch {
        throw new ApiError(400, 'invalid_interrupt_request')
      }
      const parsed = interruptTurnRequestSchema.safeParse(body)
      if (!parsed.success) throw new ApiError(400, 'invalid_interrupt_request')
      return c.json({ interrupted: await view.liveTurnManager.interrupt(c.req.param('sessionId'), parsed.data.userMessageUuid) })
    }),
  )

  app.post('/api/v2/sessions/:sessionId/runtime/ensure', (c) => v2Handle(c, 'sessions:runtime', async () => c.json(await ensureRuntime(view, c.req.param('sessionId')))))

  app.post('/api/v2/sessions/:sessionId/runtime/restart', (c) => v2Handle(c, 'sessions:restart', async () => c.json({ ok: true, restarted: await restartRuntime(view, c.req.param('sessionId')) })))

  app.get('/api/v2/sessions/:sessionId/turns/:turnId/subagents', (c) =>
    v2Handle(c, 'sessions:subagents', () => {
      const sessionId = c.req.param('sessionId')
      sessionProjectId(view, sessionId)
      if (!view.subagentStore) throw new ApiError(503, 'session_subagents_unavailable')
      const items = view.subagentStore.listTurn(sessionId, c.req.param('turnId')).map((node) => ({
        agentId: node.subagentId,
        metadataReady: node.metadataReady,
        parentAgentId: node.parentAgentId,
        agentType: node.agentType,
        name: node.name,
        description: node.description,
        model: node.model,
        transcriptVersion: node.transcriptFileSize == null || node.transcriptFileMtimeMs == null ? null : `${node.transcriptFileSize}:${node.transcriptFileMtimeMs}`,
        transcriptModifiedAtMs: node.transcriptFileMtimeMs,
      }))
      return c.json({ items })
    }),
  )

  app.get('/api/v2/sessions/:sessionId/turns/:turnId/subagents/:agentId', (c) =>
    v2Handle(c, 'sessions:subagent', async () => {
      const sessionId = c.req.param('sessionId')
      const agentId = c.req.param('agentId')
      sessionProjectId(view, sessionId)
      if (!view.subagentStore) throw new ApiError(503, 'session_subagents_unavailable')
      const selected = view.subagentStore.listTurn(sessionId, c.req.param('turnId')).find(({ subagentId }) => subagentId === agentId)
      if (!selected) throw new ApiError(404, 'subagent_not_found')
      let turns: Awaited<ReturnType<typeof projectSubagentTranscript>> = null
      if (selected.transcriptPath)
        try {
          turns = await projectSubagentTranscript(agentId, selected.transcriptPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      return c.json({ agentId, turns: (turns?.turns ?? []).map((turn) => projectTurnV2(turn, { activeTurnId: null, pendingApprovals: [] })) })
    }),
  )

  app.get('/api/v2/sessions/:sessionId/images/:imageId', (c) =>
    v2Handle(c, 'sessions:image', async () => {
      const image = await readImage(view, c.req.param('sessionId'), c.req.param('imageId'), c.req.query('agentId') || undefined)
      return new Response(new Uint8Array(image.bytes), { headers: { 'Content-Type': image.mediaType, 'Cache-Control': 'private, max-age=31536000, immutable' } })
    }),
  )

  app.get('/api/v2/sessions/:sessionId/turns/:turnId/blocks/:blockId/result', (c) =>
    v2Handle(c, 'sessions:tool-result', async () => c.json(await readToolResult(view, c.req.param('sessionId'), c.req.param('turnId'), c.req.param('blockId')))),
  )

  // ---- machine events ------------------------------------------------------------------------------------------

  app.get('/api/v2/events', (c) => {
    const notifier = input.notifier
    if (!notifier) return v2Error(c, 503, 'events_unavailable')
    return sse(c, (send) => {
      send({ type: 'connected', epoch: notifier.versionSnapshot.epoch } satisfies MachineEventV2)
      return notifier.subscribe((event) => {
        for (const change of machineEvents(event)) send(change)
      })
    })
  })
}
