import type { SessionTimelineResponse, TurnSummary } from '@cotta/shared'
import { projectTurnV2, type SessionStateV2, type TurnV2 } from '@cotta/shared/v2'
import { ProjectReadModelError, readProjectTimeline, TranscriptUnavailableError } from '../project-read-model.js'
import { locateSession, type ProjectRoutesInput } from '../routes/project-routes-shared.js'
import { ApiError } from './api-error.js'
import type { LiveOverlayStore } from './live-overlay.js'

export type SessionViewInput = ProjectRoutesInput & { liveOverlay: LiveOverlayStore }

/** A page of the session's transcript, before projection: turns oldest first. */
export type TranscriptPage = { turns: TurnSummary[]; state: SessionStateV2; nextCursor?: string }

function sessionState(input: SessionViewInput, sessionId: string, page: Pick<SessionTimelineResponse, 'activity' | 'contextUsage' | 'turnOptions'>): SessionStateV2 {
  const usage = page.contextUsage
  return {
    owner: page.activity.owner,
    phase: page.activity.phase,
    activeTurnId: page.activity.activeTurnId,
    pendingApprovals: input.liveTurnManager.pendingApprovals?.(sessionId) ?? [],
    contextUsage: usage ? { totalTokens: usage.totalTokens, maxTokens: usage.maxTokens, percentage: usage.percentage } : null,
    turnOptions: page.turnOptions,
  }
}

async function readTimeline(input: SessionViewInput, sessionId: string, options: { limit: number; before: string | null; scope?: 'control' }) {
  const projectId = locateSession(input, sessionId)?.currentProjectId
  if (!projectId) throw new ApiError(404, 'session_not_found')
  try {
    return await readProjectTimeline(input, {
      projectId,
      sessionId,
      ...(options.scope ? { scope: options.scope } : {}),
      limitTurns: options.limit,
      cursor: options.before,
      fromTurnId: null,
      anchorTurnId: null,
      pendingSubmissionUuid: null,
      waitContext: false,
    })
  } catch (error) {
    if (error instanceof ProjectReadModelError) throw new ApiError(error.code === 'session_not_found' ? 404 : 503, error.code)
    if (error instanceof TranscriptUnavailableError) throw new ApiError(404, 'session_not_found')
    throw error
  }
}

/** Reads a page of the transcript (the newest when `before` is null) and the session's state. */
export async function readTranscriptPage(input: SessionViewInput, sessionId: string, options: { limit: number; before: string | null }): Promise<TranscriptPage> {
  const page = await readTimeline(input, sessionId, options)
  if (!('turns' in page)) throw new ApiError(503, 'session_raw_transcript_unavailable')
  return { turns: page.turns, state: sessionState(input, sessionId, page), ...(page.hasMore && page.nextCursor ? { nextCursor: page.nextCursor } : {}) }
}

/** The session's state alone (no transcript read). */
export async function readSessionStateV2(input: SessionViewInput, sessionId: string): Promise<SessionStateV2> {
  return sessionState(input, sessionId, await readTimeline(input, sessionId, { limit: 1, before: null, scope: 'control' }))
}

/**
 * Projects transcript turns to v2. With `live`, the running turn's live messages are merged in first (see
 * LiveOverlayStore): only the newest page has them.
 */
export function projectTurns(input: SessionViewInput, sessionId: string, turns: TurnSummary[], state: SessionStateV2, live: boolean): TurnV2[] {
  const merged = live ? input.liveOverlay.merge(sessionId, turns) : turns
  const running = state.phase === 'busy' || state.phase === 'waiting'
  const activeTurnId = running ? (input.liveOverlay.currentTurnId(sessionId) ?? state.activeTurnId) : null
  return merged.map((turn) => projectTurnV2(turn, { activeTurnId, pendingApprovals: state.pendingApprovals }))
}
