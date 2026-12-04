import type { ListVersionsEvent } from '@cotta/shared'
import type { SessionEventV2, SessionStateV2, TimelineBlockV2, TurnV2 } from '@cotta/shared/v2'
import type { LiveTurnEvent } from '../live-turn-manager.js'
import { projectTurns, readSessionStateV2, readTranscriptPage, type SessionViewInput, type TranscriptPage } from './session-view.js'

/** Turns at the end of the session the hub watches: a running turn and the few before it that can still change. */
export const TAIL_TURNS = 4
/** Events kept for resuming a stream (`Last-Event-ID`); older ones answer with `reset`. */
const BUFFERED_EVENTS = 2000
/** Live events arrive many times a second while streaming; they are folded into one update per window. */
const LIVE_COALESCE_MS = 40
/** A hub nobody uses is kept this long, so a client that reconnects can resume. */
const IDLE_HUB_MS = 2 * 60 * 1000

/** Process-wide, so a session's sequence numbers never repeat when its hub is created again. */
let lastSeq = 0

type SessionEventBody = SessionEventV2 extends infer E ? (E extends SessionEventV2 ? Omit<E, 'seq'> : never) : never
type Subscriber = (event: SessionEventV2) => void

const textOf = (block: TimelineBlockV2): string | undefined => (block.kind === 'assistant_text' || block.kind === 'thinking' ? (block.text ?? '') : undefined)

/**
 * The events that take `previous` to `next`: `block_delta`s when only streaming text grew, else the whole `turn`.
 * Null when nothing changed.
 */
export function turnChanges(previous: TurnV2 | undefined, next: TurnV2): SessionEventBody[] | null {
  if (!previous) return [{ type: 'turn', turn: next }]
  const nextJson = JSON.stringify(next)
  if (JSON.stringify(previous) === nextJson) return null
  if (previous.blocks.length !== next.blocks.length) return [{ type: 'turn', turn: next }]
  const deltas: SessionEventBody[] = []
  for (const [index, block] of next.blocks.entries()) {
    const before = previous.blocks[index]!
    if (before.id !== block.id || before.kind !== block.kind) return [{ type: 'turn', turn: next }]
    const was = textOf(before)
    const now = textOf(block)
    if (was === now) continue
    if (was === undefined || now === undefined || !now.startsWith(was)) return [{ type: 'turn', turn: next }]
    deltas.push({ type: 'block_delta', turnId: next.turnId, blockId: block.id, append: now.slice(was.length) })
  }
  // Anything besides the grown text (status, a flag, a result) needs the whole turn.
  const withPreviousText = { ...next, blocks: next.blocks.map((block, index) => (textOf(block) === undefined ? block : { ...block, text: textOf(previous.blocks[index]!) })) }
  return JSON.stringify(withPreviousText) === JSON.stringify(previous) ? deltas : [{ type: 'turn', turn: next }]
}

class SessionHub {
  seq = lastSeq
  /** The newest event dropped from the buffer: a subscriber that saw less than this cannot resume. */
  private trimmedThrough = lastSeq
  private readonly buffer: SessionEventV2[] = []
  private readonly subscribers = new Set<Subscriber>()
  private transcript: TranscriptPage | null = null
  private turns: TurnV2[] = []
  private state: SessionStateV2 | null = null
  private pending = { transcript: true, state: false, live: false }
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> | null = null
  lastUsedMs = Date.now()

  constructor(
    private readonly input: SessionViewInput,
    readonly sessionId: string,
  ) {}

  /** Brings the snapshot up to date with everything signalled so far. */
  async sync(): Promise<void> {
    this.lastUsedMs = Date.now()
    while (this.running || this.pending.transcript || this.pending.state || this.pending.live) {
      if (this.running) await this.running
      else await this.update()
    }
  }

  snapshot(): { seq: number; turns: TurnV2[]; state: SessionStateV2 | null } {
    return { seq: this.seq, turns: this.turns, state: this.state }
  }

  signal(kind: 'transcript' | 'state' | 'live'): void {
    this.pending[kind] = true
    if (this.timer || this.running) return
    this.timer = setTimeout(
      () => {
        this.timer = null
        void this.update()
      },
      kind === 'live' ? LIVE_COALESCE_MS : 0,
    )
  }

  /** Starts a subscriber after `afterSeq`: replays what it missed, or sends `reset` when that is no longer known. */
  subscribe(subscriber: Subscriber, afterSeq: number | null): () => void {
    this.lastUsedMs = Date.now()
    if (afterSeq !== null) {
      const covered = afterSeq >= this.trimmedThrough && afterSeq <= this.seq
      if (covered) for (const event of this.buffer) if (event.seq > afterSeq) subscriber(event)
      if (!covered) subscriber({ type: 'reset', seq: this.seq })
    }
    this.subscribers.add(subscriber)
    return () => {
      this.subscribers.delete(subscriber)
      this.lastUsedMs = Date.now()
    }
  }

  idle(now: number): boolean {
    return this.subscribers.size === 0 && !this.running && now - this.lastUsedMs > IDLE_HUB_MS
  }

  reset(): void {
    this.pending.transcript = true
    this.turns = []
    this.emit({ type: 'reset' })
    this.signal('transcript')
  }

  private update(): Promise<void> {
    const pending = this.pending
    this.pending = { transcript: false, state: false, live: false }
    const run = (async () => {
      if (pending.transcript || !this.transcript) this.transcript = await readTranscriptPage(this.input, this.sessionId, { limit: TAIL_TURNS, before: null })
      else if (pending.state) this.transcript = { ...this.transcript, state: await readSessionStateV2(this.input, this.sessionId) }
      const { state } = this.transcript
      const turns = projectTurns(this.input, this.sessionId, this.transcript.turns, state, true)
      const previous = new Map(this.turns.map((turn) => [turn.turnId, turn]))
      for (const turn of turns) for (const change of turnChanges(previous.get(turn.turnId), turn) ?? []) this.emit(change)
      this.turns = turns
      if (JSON.stringify(state) !== JSON.stringify(this.state)) {
        this.state = state
        this.emit({ type: 'state', state })
      }
    })()
      .catch((error) => console.error(`v2:session-events update failed for ${this.sessionId}`, error))
      .finally(() => {
        this.running = null
        if (this.pending.transcript || this.pending.state || this.pending.live) this.signal(this.pending.live && !this.pending.transcript ? 'live' : 'transcript')
      })
    this.running = run
    return run
  }

  private emit(body: SessionEventBody): void {
    lastSeq += 1
    this.seq = lastSeq
    const event = { ...body, seq: lastSeq } as SessionEventV2
    this.buffer.push(event)
    if (this.buffer.length > BUFFERED_EVENTS) this.trimmedThrough = this.buffer.splice(0, this.buffer.length - BUFFERED_EVENTS).at(-1)!.seq
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event)
      } catch (error) {
        console.error('v2:session-events subscriber failed', error)
      }
    }
  }
}

/**
 * Per-session v2 event streams. A session's hub keeps the projected tail of its timeline and turns every change —
 * a live event, a transcript write, a run-state change — into `turn`, `block_delta` and `state` events, numbered by
 * `seq`. The timeline route reads the same snapshot, so a client that reads the timeline and then subscribes after its
 * `seq` misses nothing and sees nothing twice.
 */
export class SessionEventHubs {
  private readonly hubs = new Map<string, SessionHub>()
  private readonly sweeper: ReturnType<typeof setInterval>

  constructor(private readonly input: SessionViewInput) {
    this.sweeper = setInterval(() => this.sweep(), 30_000)
    this.sweeper.unref?.()
  }

  hub(sessionId: string): SessionHub {
    let hub = this.hubs.get(sessionId)
    if (!hub) {
      hub = new SessionHub(this.input, sessionId)
      this.hubs.set(sessionId, hub)
    }
    return hub
  }

  /** Live runtime events for any session (from LiveTurnManager.subscribeAll). */
  onLiveEvent(sessionId: string, event: LiveTurnEvent): void {
    const hub = this.hubs.get(sessionId)
    if (!hub) return
    // Messages are in the live overlay already; the transcript write that follows is signalled on its own. The end
    // of a turn changes the run state too.
    const type = (event as { type?: unknown }).type
    hub.signal(type === 'cotta_run_state_changed' ? 'state' : type === 'result' || type === 'cotta_live_turn_failed' ? 'transcript' : 'live')
  }

  /** Index changes (transcript writes, removals, run-state signals). */
  onIndexChange(event: ListVersionsEvent): void {
    for (const { sessionId } of event.sessionVersions) this.hubs.get(sessionId)?.signal('transcript')
    for (const change of event.sessionChanges) {
      const hub = this.hubs.get(change.sessionId)
      if (!hub) continue
      if (change.kind === 'removed' || change.reset) hub.reset()
      else hub.signal('transcript')
    }
    // Run-state changes arrive as project list changes; any hub of that project re-reads its state.
    if (event.projectVersions.length > 0) for (const hub of this.hubs.values()) hub.signal('state')
  }

  close(): void {
    clearInterval(this.sweeper)
    this.hubs.clear()
  }

  private sweep(now = Date.now()): void {
    for (const [sessionId, hub] of this.hubs) if (hub.idle(now)) this.hubs.delete(sessionId)
  }
}
