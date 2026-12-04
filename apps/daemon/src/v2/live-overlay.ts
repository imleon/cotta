import type { TurnSummary } from '@cotta/shared'
import {
  applySdkMessage,
  isPrimaryUserMessage,
  isRecord,
  localCommandRoot,
  materializeTimelineTurns,
  messageIdentity,
  type OverlayMessageSource,
  sdkMessageUuid,
  timelineTurnIndex,
} from '@cotta/shared/timeline'
import type { LiveTurnEvent } from '../live-turn-manager.js'

type SessionOverlay = {
  /** Turns holding the live messages; merged into the transcript's turns when read. */
  turns: TurnSummary[]
  sources: Map<string, OverlayMessageSource>
  /** The turn live messages are appended to (the primary user message the runtime is answering). */
  currentTurnId: string | null
  /** When the turn ended; the overlay is dropped once the transcript holds everything it had. */
  endedAtMs: number | null
}

/** An ended turn's overlay is kept at most this long, should the transcript never catch up (a turn that failed early). */
const ENDED_OVERLAY_TTL_MS = 10 * 60 * 1000

const emptyIndex = timelineTurnIndex([])

/**
 * The live half of a session's timeline: what the runtime said in the running turn before Claude Code wrote it to the
 * transcript (streaming text above all). Kept for every session from the turn's start, whoever is watching, so a client
 * that opens the session mid-turn sees the same turn as one that watched it from the start. This is the daemon's copy
 * of what the Electron UI did with the raw event stream.
 */
export class LiveOverlayStore {
  private readonly sessions = new Map<string, SessionOverlay>()

  apply(sessionId: string, event: LiveTurnEvent, activeTurnId: string | null, now = Date.now()): void {
    const raw: unknown = event
    if (!isRecord(raw) || raw.type === 'cotta_run_state_changed') return
    let overlay = this.sessions.get(sessionId)
    if (!overlay) {
      overlay = { turns: [], sources: new Map(), currentTurnId: activeTurnId, endedAtMs: null }
      this.sessions.set(sessionId, overlay)
    }
    if (raw.type !== 'cotta_live_turn_failed') {
      const id = messageIdentity(raw)
      const uuid = sdkMessageUuid(raw)
      if (id) overlay.sources.set(id, 'LIVE')
      if (uuid) overlay.sources.set(`uuid:${uuid}`, 'LIVE')
    }
    if (raw.type === 'user' && isPrimaryUserMessage(raw)) {
      overlay.currentTurnId = sdkMessageUuid(raw) ?? overlay.currentTurnId
      overlay.endedAtMs = null
    }
    const command = localCommandRoot(raw)
    if (command) {
      overlay.turns = applySdkMessage(overlay.turns, command.message, emptyIndex, overlay.currentTurnId, now).turns
      overlay.currentTurnId = command.uuid
      overlay.endedAtMs = null
      return
    }
    const result = applySdkMessage(overlay.turns, raw, emptyIndex, overlay.currentTurnId ?? activeTurnId, now)
    overlay.turns = result.turns
    overlay.currentTurnId = result.terminal ? null : result.currentUserMessageUuid
    if (result.terminal || raw.type === 'cotta_live_turn_failed') overlay.endedAtMs = now
  }

  /**
   * The transcript's turns with the session's live messages merged in (live turns not yet in the transcript are
   * appended). Drops the overlay once the turn has ended and the transcript represents all of it.
   */
  merge(sessionId: string, transcriptTurns: TurnSummary[], now = Date.now()): TurnSummary[] {
    const overlay = this.sessions.get(sessionId)
    if (!overlay) return transcriptTurns
    if (overlay.endedAtMs !== null && now - overlay.endedAtMs > ENDED_OVERLAY_TTL_MS) {
      this.sessions.delete(sessionId)
      return transcriptTurns
    }
    const { turns } = materializeTimelineTurns(overlay.turns, transcriptTurns, overlay.sources)
    if (overlay.endedAtMs !== null && this.representedBy(overlay, transcriptTurns)) this.sessions.delete(sessionId)
    return turns
  }

  /** The turn the runtime is answering, as the live stream saw it. */
  currentTurnId(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.currentTurnId ?? null
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  private representedBy(overlay: SessionOverlay, transcriptTurns: TurnSummary[]): boolean {
    const index = timelineTurnIndex(transcriptTurns)
    return overlay.turns.every((turn) =>
      turn.messages.every((message) => {
        if (!isRecord(message) || message.type === 'stream_event' || message.type === 'result' || message.type === 'cotta_live_turn_failed') return true
        const id = messageIdentity(message)
        return id === null || index.messageIds.has(id) || index.primaryUserUuids.has(sdkMessageUuid(message) ?? '')
      }),
    )
  }
}
