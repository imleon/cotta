import type { AskUserQuestionDecisionRequest, SessionRuntimeResponse, ToolApprovalDecisionRequest, TurnOptionsUpdateRequest } from '@cotta/shared'
import { answerPermission, answerQuestion } from '../answer-request.js'
import { ClaudeCliUnavailableError } from '../claude-cli/readiness.js'
import { isActiveCliSessionMetadata } from '../claude-session-registry.js'
import { ProjectDirectoryUnavailableError, SessionDeletingError, SessionExternallyOwnedError, SessionProjectMismatchError, SessionTurnInProgressError } from '../live-turn-manager.js'
import { RequestIdConflictError } from '../request-ledger.js'
import { TranscriptUnavailableError } from '../session-raw-transcript-cache.js'
import { SessionTranscriptMutationError } from '../session-transcript-mutations.js'
import { SubmitTurnError, submitTurn } from '../submit-turn.js'
import { normalizeModelEffortSelection, persistedTurnOptions, readSettings, resolveTurnOptions, validateTurnOptions } from '../turn-options.js'
import { ApiError } from '../v2/api-error.js'
import { locateSession, type ProjectRoutesInput, resolveSessionProject } from './project-routes-shared.js'

/**
 * Session operations shared by Machine API v1 and v2 routes. Expected failures throw ApiError with the codes v1 has
 * always answered; each route version renders them in its own error shape.
 */

/** The expected failures of starting a turn, as API errors; anything else is rethrown. */
export function turnSubmissionError(error: unknown): never {
  if (error instanceof SubmitTurnError) throw new ApiError(error.code === 'session_not_found' ? 404 : 400, error.code)
  if (error instanceof ProjectDirectoryUnavailableError) throw new ApiError(409, 'project_directory_unavailable')
  if (error instanceof SessionProjectMismatchError) throw new ApiError(409, 'session_project_mismatch')
  if (error instanceof SessionExternallyOwnedError) throw new ApiError(409, 'session_externally_owned')
  if (error instanceof SessionTurnInProgressError) throw new ApiError(409, 'session_turn_in_progress')
  if (error instanceof SessionDeletingError) throw new ApiError(409, 'session_deleting')
  if (error instanceof RequestIdConflictError) throw new ApiError(409, 'request_id_conflict')
  if (error instanceof ClaudeCliUnavailableError) throw new ApiError(503, error.code, error.message, { message: error.message })
  throw error
}

/** Starts a new session in `projectId` (`sessionId` chosen by the client) or the next turn of an existing one. */
export async function startTurn(
  input: ProjectRoutesInput,
  target: { projectId: string; sessionId: string; resume: boolean },
  body: Pick<Parameters<typeof submitTurn>[1], 'text' | 'images' | 'userMessageUuid'>,
): Promise<Awaited<ReturnType<typeof submitTurn>>> {
  try {
    return await submitTurn(input, { ...target, text: body.text, images: body.images, userMessageUuid: body.userMessageUuid })
  } catch (error) {
    turnSubmissionError(error)
  }
}

export function setSessionPinned(input: ProjectRoutesInput, sessionId: string, pinned: boolean): void {
  if (!input.sessionPinStore) throw new ApiError(503, 'session_pins_unavailable')
  const session = resolveSessionProject(input, sessionId)
  if (!session?.currentProjectId) throw new ApiError(404, 'session_not_found')
  if (pinned) input.sessionPinStore.pin(session.currentProjectId, sessionId)
  else input.sessionPinStore.unpin(session.currentProjectId, sessionId)
}

export async function renameSession(input: ProjectRoutesInput, projectId: string, sessionId: string, title: string): Promise<void> {
  try {
    const renamed = await input.claudeCodeApi.renameSession(projectId, sessionId, title)
    if (!renamed) throw new ApiError(404, 'session_not_found')
  } catch (error) {
    if (error instanceof SessionTranscriptMutationError) throw new ApiError(409, 'session_transcript_conflict', error.message, { message: error.message })
    throw error
  }
  const change = { projectId, sessionId, kind: 'changed' as const }
  try {
    if (input.sessionSearchStore && !input.sessionSearchStore.updateTitle(sessionId, title)) throw new Error('Session is missing from the search index')
  } catch (error) {
    console.error('session:rename search index update failed', sessionId, error)
  }
  try {
    await input.syncTranscriptIndex?.(change)
  } catch (error) {
    console.error('session:rename index sync failed', sessionId, error)
  }
  try {
    input.indexChangeNotifier?.publishChange(change)
  } catch (error) {
    console.error('session:rename notification failed', sessionId, error)
  }
}

export async function forkSession(input: ProjectRoutesInput, projectId: string, sourceSessionId: string, upToMessageId: string | undefined): Promise<{ projectId: string; sessionId: string }> {
  try {
    const sessionId = await input.claudeCodeApi.forkSession(projectId, sourceSessionId, upToMessageId)
    if (!sessionId) throw new ApiError(404, 'session_not_found')
    const change = { projectId, sessionId, kind: 'changed' as const }
    await input.syncTranscriptIndex?.(change)
    input.indexChangeNotifier?.publishChange(change)
    return { projectId, sessionId }
  } catch (error) {
    if (error instanceof SessionTranscriptMutationError) throw new ApiError(409, 'session_transcript_conflict', error.message, { message: error.message })
    throw error
  }
}

/** Deletes a session and its transcript, interrupting a turn the daemon runs in it. */
export async function deleteSession(input: ProjectRoutesInput, projectId: string, sessionId: string): Promise<void> {
  try {
    const locatedSession = locateSession(input, sessionId)
    if (!locatedSession?.currentProjectId) throw new ApiError(404, 'session_not_found')
    if (input.transcriptSyncer) await input.transcriptSyncer(locatedSession.currentProjectId, sessionId, locatedSession.fileSize ?? undefined)
    if (resolveSessionProject(input, sessionId)?.currentProjectId !== projectId) throw new ApiError(404, 'session_not_found')
    const metadata = input.sessionMetadataReader?.(sessionId)
    if (metadata && isActiveCliSessionMetadata(metadata)) throw new ApiError(409, 'session_externally_owned')
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error instanceof TranscriptUnavailableError) throw new ApiError(404, 'session_not_found')
    console.error('session:delete preflight failed', error)
    throw new ApiError(500, 'session_delete_failed')
  }

  const runState = input.liveTurnManager.sessionRunState(sessionId)
  const turnWasRunning = runState !== null && runState.phase !== 'idle'
  const executeDelete = async (): Promise<void> => {
    try {
      const metadata = input.sessionMetadataReader?.(sessionId)
      if (metadata && isActiveCliSessionMetadata(metadata)) throw new ApiError(409, 'session_externally_owned')
      const deleted = await input.claudeCodeApi.deleteSession(projectId, sessionId)
      if (!deleted) throw new ApiError(404, turnWasRunning ? 'session_not_found_after_interrupt' : 'session_not_found')
      input.liveTurnManager.clearRuntimeTurnProjection(sessionId)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (error instanceof SessionTranscriptMutationError) throw new ApiError(409, 'session_transcript_conflict', error.message, { message: error.message })
      console.error('session:delete failed', error)
      throw new ApiError(500, turnWasRunning ? 'session_delete_failed_after_interrupt' : 'session_delete_failed')
    }
  }
  if (input.liveTurnManager.runWithSessionDeleted) {
    try {
      await input.liveTurnManager.runWithSessionDeleted(sessionId, executeDelete)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (error instanceof SessionDeletingError) throw new ApiError(409, 'session_deleting')
      console.error('session:delete runtime close failed', error)
      throw new ApiError(500, 'session_delete_runtime_close_failed')
    }
  } else {
    try {
      if (!input.liveTurnManager.close) throw new Error('Session runtime close is unavailable')
      await input.liveTurnManager.close(sessionId)
    } catch (error) {
      console.error('session:delete runtime close failed', error)
      throw new ApiError(500, 'session_delete_runtime_close_failed')
    }
    await executeDelete()
  }

  const change = { projectId, sessionId, kind: 'removed' as const }
  try {
    await input.syncTranscriptIndex?.(change)
  } catch (error) {
    console.error('session:delete index sync failed', error)
    throw new ApiError(500, 'session_delete_index_cleanup_failed')
  }
  try {
    input.indexChangeNotifier?.publishChange(change)
  } catch (error) {
    console.error('session:delete notification failed', error)
  }
}

/**
 * Changes a session's permission mode, model or effort. Updates to one session run one after another (`serialize`);
 * a running runtime takes the new options at once.
 */
export function createTurnOptionsUpdater(input: ProjectRoutesInput) {
  const turnOptionsUpdates = new Map<string, Promise<unknown>>()

  function serialize<T>(sessionId: string, update: () => Promise<T>): Promise<T> {
    const previous = turnOptionsUpdates.get(sessionId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(update)
    turnOptionsUpdates.set(sessionId, current)
    void current
      .finally(() => {
        if (turnOptionsUpdates.get(sessionId) === current) turnOptionsUpdates.delete(sessionId)
      })
      .catch(() => undefined)
    return current
  }

  async function notifyChanged(sessionId: string): Promise<void> {
    try {
      const projectId = locateSession(input, sessionId)?.currentProjectId
      if (projectId) input.indexChangeNotifier?.publishSessionVersion?.(projectId, sessionId, input.timelineVersionReader(projectId, sessionId))
    } catch (error) {
      console.error('session:turn-options notification failed', error)
    }
  }

  return async function updateTurnOptions(sessionId: string, update: TurnOptionsUpdateRequest): Promise<void> {
    if (!input.turnOptionsStore) throw new ApiError(503, 'turn_options_unavailable')
    const store = input.turnOptionsStore
    const validationError = await serialize(sessionId, async () => {
      const settings = readSettings(input.settingsStore)
      const normalized = update.model === undefined ? update : { ...update, ...normalizeModelEffortSelection({ model: update.model, effort: update.effort! }, settings) }
      const current = store.getSessionTurnOptions(sessionId)
      const prePlanPermissionMode = normalized.permissionMode === 'plan' ? resolveTurnOptions({ sessionId, settingsStore: input.settingsStore, turnOptionsStore: store }).permissionMode : null
      const candidate = { permissionMode: current?.permissionMode ?? null, model: current?.model ?? null, effort: current?.effort ?? null, ...normalized }
      const candidateOptions = resolveTurnOptions({ sessionId, settingsStore: input.settingsStore, turnOptionsStore: { getSessionTurnOptions: () => candidate } })
      const validation = validateTurnOptions(candidateOptions, input.settingsStore)
      if (!validation.ok) return validation.error
      if (!store.setSessionTurnOptions(sessionId, normalized, Date.now(), prePlanPermissionMode)) throw new Error('Turn options update was superseded before commit')
      const options = resolveTurnOptions({ sessionId, settingsStore: input.settingsStore, turnOptionsStore: store })
      let projectId: string | undefined
      try {
        projectId = resolveSessionProject(input, sessionId)?.currentProjectId ?? undefined
      } catch (error) {
        console.error('session:turn-options project resolve failed', error)
      }
      try {
        await input.liveTurnManager.syncExistingRuntimeOptions?.({
          ...(projectId ? { projectId } : {}),
          sessionId,
          permissionMode: options.permissionMode,
          model: options.model,
          effort: options.effort,
        })
      } catch (error) {
        console.error('session:turn-options runtime sync failed', error)
      }
      await notifyChanged(sessionId)
      return null
    })
    if (validationError) throw new ApiError(400, validationError)
  }
}

function runtimeErrors(error: unknown): never {
  if (error instanceof ProjectDirectoryUnavailableError) throw new ApiError(409, 'project_directory_unavailable')
  if (error instanceof SessionProjectMismatchError) throw new ApiError(409, 'session_project_mismatch')
  if (error instanceof SessionDeletingError) throw new ApiError(409, 'session_deleting')
  throw error
}

/** Restarts the session's Claude Code runtime (the daemon must hold one). */
export async function restartRuntime(input: ProjectRoutesInput, sessionId: string): Promise<boolean> {
  try {
    const locatedSession = locateSession(input, sessionId)
    if (!locatedSession?.currentProjectId) throw new ApiError(404, 'session_not_found')
    if (!input.liveTurnManager.restartRuntime || !input.liveTurnManager.hasRuntime) throw new ApiError(503, 'session_restart_unavailable')
    if (!input.liveTurnManager.hasRuntime(sessionId)) throw new ApiError(409, 'session_runtime_not_found')
    if (input.transcriptSyncer) await input.transcriptSyncer(locatedSession.currentProjectId, sessionId, locatedSession.fileSize ?? undefined)
    const session = resolveSessionProject(input, sessionId)
    if (!session?.currentProjectId) throw new ApiError(404, 'session_not_found')
    const metadata = input.sessionMetadataReader?.(sessionId) ?? null
    if (metadata !== null) {
      const restarted = await input.liveTurnManager.restartRuntime({ projectId: session.currentProjectId, sessionId, permissionMode: 'default', rebuild: false })
      input.indexChangeNotifier?.publishSessionVersion?.(session.currentProjectId, sessionId, input.timelineVersionReader(session.currentProjectId, sessionId))
      return restarted
    }
    const options = resolveTurnOptions({ sessionId, settingsStore: input.settingsStore, turnOptionsStore: input.turnOptionsStore })
    const validation = validateTurnOptions(options, input.settingsStore)
    if (!validation.ok) throw new ApiError(400, validation.error)
    const restarted = await input.liveTurnManager.restartRuntime({
      projectId: session.currentProjectId,
      sessionId,
      permissionMode: options.permissionMode,
      ...(options.model ? { model: options.model } : {}),
      effort: options.effort,
      rebuild: true,
    })
    input.indexChangeNotifier?.publishSessionVersion?.(session.currentProjectId, sessionId, input.timelineVersionReader(session.currentProjectId, sessionId))
    return restarted
  } catch (error) {
    runtimeErrors(error)
  }
}

/** Starts (or keeps) the session's runtime ahead of a turn; a session another Claude Code runs is left alone. */
export async function ensureRuntime(input: ProjectRoutesInput, sessionId: string): Promise<SessionRuntimeResponse> {
  try {
    const locatedSession = locateSession(input, sessionId)
    if (!locatedSession?.currentProjectId) throw new ApiError(404, 'session_not_found')
    if (input.transcriptSyncer) await input.transcriptSyncer(locatedSession.currentProjectId, sessionId, locatedSession.fileSize ?? undefined)
    const session = resolveSessionProject(input, sessionId)
    if (!session?.currentProjectId) throw new ApiError(404, 'session_not_found')
    const options = resolveTurnOptions({ sessionId, settingsStore: input.settingsStore, turnOptionsStore: input.turnOptionsStore })
    const validation = validateTurnOptions(options, input.settingsStore)
    if (!validation.ok) throw new ApiError(400, validation.error)
    const externallyOwned = (input.sessionMetadataReader?.(sessionId) ?? null) !== null
    let initializationResult: unknown = null
    if (!externallyOwned) {
      initializationResult =
        (await input.liveTurnManager.ensureRuntime({
          projectId: session.currentProjectId,
          sessionId,
          permissionMode: options.permissionMode,
          ...(options.model ? { model: options.model } : {}),
          effort: options.effort,
        })) ?? null
    }
    const contextUsage = (!externallyOwned ? await input.liveTurnManager.contextUsage?.(sessionId, true) : null) ?? input.sessionContextUsageStore?.getContextUsage(sessionId) ?? null
    return { ok: true, projectId: session.currentProjectId, sessionId, settings: persistedTurnOptions(options), initializationResult, contextUsage }
  } catch (error) {
    runtimeErrors(error)
  }
}

export function respondToPermission(input: ProjectRoutesInput, sessionId: string, requestId: string, decision: ToolApprovalDecisionRequest): { status: string } {
  const result = answerPermission(input, sessionId, requestId, decision)
  if (!result) throw new ApiError(503, 'permissions_unavailable')
  if (result.status === 'not_found') throw new ApiError(404, 'permission_request_not_found')
  if (result.status === 'invalid_update') throw new ApiError(400, 'invalid_permission_update')
  if (result.status === 'conflict') throw new ApiError(409, 'permission_already_answered', undefined, { decision: result.decision })
  return { status: result.status }
}

export function respondToQuestion(input: ProjectRoutesInput, sessionId: string, requestId: string, decision: AskUserQuestionDecisionRequest): { status: string } {
  const result = answerQuestion(input, sessionId, requestId, decision)
  if (!result) throw new ApiError(503, 'questions_unavailable')
  if (result.status === 'not_found' || result.status === 'invalid_update') throw new ApiError(404, 'question_request_not_found')
  if (result.status === 'conflict') throw new ApiError(409, 'question_already_answered', undefined, { decision: result.decision })
  return { status: result.status }
}
