import {
  askUserQuestionDecisionRequestSchema,
  COMPOSER_TURN_BODY_MAX_BYTES,
  createTurnRequestSchema,
  deleteSessionRequestSchema,
  deleteSessionResponseSchema,
  forkSessionRequestSchema,
  forkSessionResponseSchema,
  interruptTurnRequestSchema,
  renameSessionRequestSchema,
  renameSessionResponseSchema,
  restartSessionRuntimeResponseSchema,
  sessionContextUsageResponseSchema,
  sessionPinUpdateRequestSchema,
  sessionPinUpdateResponseSchema,
  sessionRuntimeResponseSchema,
  toolApprovalDecisionRequestSchema,
  toolApprovalDecisionResponseSchema,
  turnOptionsUpdateRequestSchema,
  turnSubmissionStatusResponseSchema,
} from '@cotta/shared'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { turnSubmissionStatus } from '../submit-turn.js'
import { ApiError, v1Handle } from '../v2/api-error.js'
import { type ProjectRoutesInput, resolveSessionProject } from './project-routes-shared.js'
import {
  createTurnOptionsUpdater,
  deleteSession,
  ensureRuntime,
  forkSession,
  renameSession,
  respondToPermission,
  respondToQuestion,
  restartRuntime,
  setSessionPinned,
  startTurn,
} from './session-operations.js'

const createTurnBodyLimit = bodyLimit({ maxSize: COMPOSER_TURN_BODY_MAX_BYTES, onError: (c) => c.json({ error: 'turn_request_too_large' }, 413) })

/** v1 renders a shared operation's ApiError as `{ error: code }`; anything unexpected is logged and answers 500 `failure`. */
function handle(c: Context, name: string, failure: string, run: () => Promise<Response> | Response): Promise<Response> {
  return v1Handle(c, run, (error) => {
    console.error(`${name} failed`, error)
    return c.json({ error: failure }, 500)
  })
}

export function registerProjectSessionRoutes(app: Hono, input: ProjectRoutesInput): void {
  const updateTurnOptions = createTurnOptionsUpdater(input)

  app.post('/api/projects/:projectId/sessions', createTurnBodyLimit, (c) =>
    handle(c, 'sessions:create', 'session_create_failed', async () => {
      const parsed = createTurnRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_turn_request')
      if (!parsed.data.sessionId) throw new ApiError(400, 'session_id_required')
      return c.json(await startTurn(input, { projectId: c.req.param('projectId'), sessionId: parsed.data.sessionId, resume: false }, parsed.data), 202)
    }),
  )

  app.post('/api/sessions/:sessionId/turns', createTurnBodyLimit, (c) =>
    handle(c, 'turns:create', 'turn_create_failed', async () => {
      const sessionId = c.req.param('sessionId')
      const parsed = createTurnRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_turn_request')
      if (parsed.data.sessionId && parsed.data.sessionId !== sessionId) throw new ApiError(400, 'session_id_mismatch')
      return c.json(await startTurn(input, { projectId: '', sessionId, resume: true }, parsed.data), 202)
    }),
  )

  app.get('/api/sessions/:sessionId/turns/:userMessageUuid', (c) =>
    handle(c, 'turns:status', 'turn_status_failed', () => c.json(turnSubmissionStatusResponseSchema.parse(turnSubmissionStatus(input, c.req.param('sessionId'), c.req.param('userMessageUuid'))))),
  )

  app.put('/api/sessions/:sessionId/pin', (c) =>
    handle(c, 'session:pin', 'session_pin_failed', async () => {
      if (!input.sessionPinStore) throw new ApiError(503, 'session_pins_unavailable')
      const parsed = sessionPinUpdateRequestSchema.safeParse(await c.req.json())
      if (!parsed.success) throw new ApiError(400, 'invalid_session_pin_update')
      setSessionPinned(input, c.req.param('sessionId'), parsed.data.pinned)
      return c.json(sessionPinUpdateResponseSchema.parse({ ok: true }))
    }),
  )

  app.post('/api/projects/:projectId/sessions/:sessionId/rename', (c) =>
    handle(c, 'session:rename', 'session_rename_failed', async () => {
      const parsed = renameSessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_session_title')
      await renameSession(input, c.req.param('projectId'), c.req.param('sessionId'), parsed.data.title)
      return c.json(renameSessionResponseSchema.parse({ ok: true }))
    }),
  )

  app.post('/api/projects/:projectId/sessions/:sessionId/fork', (c) =>
    handle(c, 'session:fork', 'session_fork_failed', async () => {
      const parsed = forkSessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_fork_target')
      return c.json(forkSessionResponseSchema.parse(await forkSession(input, c.req.param('projectId'), c.req.param('sessionId'), parsed.data.upToMessageId)), 201)
    }),
  )

  app.post('/api/projects/:projectId/sessions/:sessionId/delete', (c) =>
    handle(c, 'session:delete', 'session_delete_failed', async () => {
      const sessionId = c.req.param('sessionId')
      const parsed = deleteSessionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success || parsed.data.confirmationSessionId !== sessionId) throw new ApiError(400, 'invalid_session_delete_confirmation')
      await deleteSession(input, c.req.param('projectId'), sessionId)
      return c.json(deleteSessionResponseSchema.parse({ ok: true }))
    }),
  )

  app.get('/api/sessions/:sessionId/context-usage', (c) =>
    handle(c, 'session:context usage', 'session_context_usage_failed', async () => {
      const sessionId = c.req.param('sessionId')
      if (!resolveSessionProject(input, sessionId)) throw new ApiError(404, 'session_not_found')
      const waitForRefresh = c.req.query('wait') === 'true'
      return c.json(
        sessionContextUsageResponseSchema.parse({
          contextUsage: waitForRefresh
            ? ((await input.liveTurnManager.contextUsage?.(sessionId, true)) ?? input.sessionContextUsageStore?.getContextUsage(sessionId) ?? null)
            : (input.sessionContextUsageStore?.getContextUsage(sessionId) ?? null),
        }),
      )
    }),
  )

  app.put('/api/sessions/:sessionId/turn-options', (c) =>
    handle(c, 'session:turn-options', 'turn_options_failed', async () => {
      if (!input.turnOptionsStore) throw new ApiError(503, 'turn_options_unavailable')
      const parsed = turnOptionsUpdateRequestSchema.safeParse(await c.req.json())
      if (!parsed.success) throw new ApiError(400, 'invalid_turn_options_update')
      await updateTurnOptions(c.req.param('sessionId'), parsed.data)
      return c.json({ ok: true })
    }),
  )

  app.post('/api/sessions/:sessionId/restart', (c) =>
    handle(c, 'session:restart', 'session_restart_failed', async () =>
      c.json(restartSessionRuntimeResponseSchema.parse({ ok: true, restarted: await restartRuntime(input, c.req.param('sessionId')) })),
    ),
  )

  app.post('/api/sessions/:sessionId/runtime', (c) =>
    handle(c, 'session:runtime', 'session_runtime_failed', async () => c.json(sessionRuntimeResponseSchema.parse(await ensureRuntime(input, c.req.param('sessionId'))))),
  )

  app.post('/api/sessions/:sessionId/interrupt', (c) =>
    handle(c, 'session:interrupt', 'session_interrupt_failed', async () => {
      // The body is optional: older clients interrupt whatever is running.
      const raw = (await c.req.text()).trim()
      let body: unknown = {}
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          throw new ApiError(400, 'invalid_interrupt_request')
        }
      }
      const parsed = interruptTurnRequestSchema.safeParse(body)
      if (!parsed.success) throw new ApiError(400, 'invalid_interrupt_request')
      return c.json({ interrupted: await input.liveTurnManager.interrupt(c.req.param('sessionId'), parsed.data.userMessageUuid) })
    }),
  )

  app.post('/api/sessions/:sessionId/permissions/:requestId', (c) =>
    handle(c, 'session:permission', 'session_permission_failed', async () => {
      const parsed = toolApprovalDecisionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_permission_decision')
      const { status } = respondToPermission(input, c.req.param('sessionId'), c.req.param('requestId'), parsed.data)
      return c.json(toolApprovalDecisionResponseSchema.parse({ ok: true, status }))
    }),
  )

  app.post('/api/sessions/:sessionId/questions/:requestId', (c) =>
    handle(c, 'session:question', 'session_question_failed', async () => {
      const parsed = askUserQuestionDecisionRequestSchema.safeParse(await c.req.json().catch(() => null))
      if (!parsed.success) throw new ApiError(400, 'invalid_question_decision')
      const { status } = respondToQuestion(input, c.req.param('sessionId'), c.req.param('requestId'), parsed.data)
      return c.json(toolApprovalDecisionResponseSchema.parse({ ok: true, status }))
    }),
  )
}
