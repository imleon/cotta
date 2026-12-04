import type { SessionRunState } from '@cotta/shared'
import type { SessionEventV2, SessionTimelineV2 } from '@cotta/shared/v2'
import { describe, expect, it } from 'vitest'
import type { LiveTurnEvent } from '../live-turn-manager.js'
import { createTestApp } from '../routes/project-routes-test-helpers.js'

type Listener = (sessionId: string, event: LiveTurnEvent) => void

function liveApp(runState: SessionRunState | null = null) {
  let listener: Listener = () => {}
  const state = { runState }
  const app = createTestApp({}, undefined, {
    liveTurnManager: {
      ensureRuntime: () => {},
      sessionRunState: () => state.runState,
      runtimeTurnProjection: () => null,
      clearRuntimeTurnProjection: () => {},
      startTurn: async () => {
        throw new Error('not implemented')
      },
      acknowledgeCompletedTurn: () => false,
      interrupt: async () => false,
      subscribe: () => () => {},
      subscribeAll: (next: Listener) => {
        listener = next
        return () => {}
      },
      pendingApprovals: () => [],
    },
  })
  // Fixtures are partial SDK messages.
  const emit = (event: Record<string, unknown>) => listener('session-newest', event as unknown as LiveTurnEvent)
  return { app, emit, state }
}

const running: SessionRunState = { phase: 'running', activeUserMessageUuid: 'user-live', lastTurn: null }
const liveUser = { type: 'user', uuid: 'user-live', session_id: 'session-newest', parent_tool_use_id: null, message: { role: 'user', content: 'Stream please' } }
const stream = (uuid: string, event: Record<string, unknown>) => ({ type: 'stream_event', uuid, session_id: 'session-newest', parent_tool_use_id: null, event })

/** Reads SSE events from a response until `done` says so. */
async function readEvents(response: Response, done: (events: SessionEventV2[]) => boolean): Promise<{ events: SessionEventV2[]; ids: string[]; cancel: () => Promise<void> }> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const events: SessionEventV2[] = []
  const ids: string[] = []
  let buffer = ''
  while (!done(events)) {
    const { value, done: ended } = await reader.read()
    if (ended) break
    buffer += decoder.decode(value)
    let end = buffer.indexOf('\n\n')
    while (end >= 0) {
      const chunk = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const id = /^id: (\d+)$/m.exec(chunk)?.[1]
      const data = /^data: (.*)$/m.exec(chunk)?.[1]
      if (data) {
        events.push(JSON.parse(data) as SessionEventV2)
        if (id) ids.push(id)
      }
      end = buffer.indexOf('\n\n')
    }
  }
  return { events, ids, cancel: () => reader.cancel() }
}

describe('Machine API v2 routes', () => {
  it('answers health with the route versions, and errors in the v2 shape', async () => {
    const { app } = liveApp()
    expect(await (await app.request('/api/v2/machine/health')).json()).toMatchObject({ ok: true, apiVersions: [1, 2] })
    const missing = await app.request('/api/v2/sessions/nope/timeline')
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: { code: 'session_not_found', message: 'session not found' } })
  })

  it('lists projects and sessions as items', async () => {
    const { app } = liveApp()
    const projects = (await (await app.request('/api/v2/projects')).json()) as { items: Array<{ id: string }>; nextCursor?: string }
    expect(projects.items.map((item) => item.id)).toEqual(['project-one'])
    expect(projects.nextCursor).toBeUndefined()
    const sessions = (await (await app.request('/api/v2/projects/project-one/sessions?limit=1')).json()) as { items: Array<{ id: string }>; nextCursor?: string; project: { id: string } }
    expect(sessions.items.map((item) => item.id)).toEqual(['session-newest'])
    expect(sessions.nextCursor).toBe('session-newest')
    expect(sessions.project.id).toBe('project-one')
  })

  it('serves the projected timeline with a sequence number and the session state', async () => {
    const { app } = liveApp()
    const timeline = (await (await app.request('/api/v2/sessions/session-newest/timeline')).json()) as SessionTimelineV2
    expect(timeline.sessionId).toBe('session-newest')
    expect(typeof timeline.seq).toBe('number')
    expect(timeline.turns.map((turn) => turn.turnId).slice(0, 2)).toEqual(['user-1', 'user-2'])
    expect(timeline.turns[0]!.blocks.map((block) => block.kind)).toEqual(['user_message', 'assistant_text'])
    expect(timeline.turns[1]!.blocks.find((block) => block.kind === 'tool_call')).toMatchObject({ toolUseId: 'toolu_123', display: { kind: 'read', path: '/tmp/example.ts' } })
    expect(timeline.state).toMatchObject({ owner: null, phase: 'idle', pendingApprovals: [] })
  })

  it('shows a running turn from its live messages, then streams its text as block deltas', async () => {
    const { app, emit, state } = liveApp()
    state.runState = running
    emit(liveUser)
    emit(stream('s0', { type: 'message_start', message: { id: 'msg_live' } }))
    emit(stream('s1', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    emit(stream('s2', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }))

    // A client opening the session mid-turn sees what streamed so far.
    const timeline = (await (await app.request('/api/v2/sessions/session-newest/timeline')).json()) as SessionTimelineV2
    const live = timeline.turns.at(-1)!
    expect(live).toMatchObject({ turnId: 'user-live', status: 'running' })
    expect(live.blocks).toEqual([{ kind: 'user_message', id: 'user-live:user', text: 'Stream please' }, expect.objectContaining({ kind: 'assistant_text', id: 'msg_live:0', text: 'Hel' })])

    const response = await app.request(`/api/v2/sessions/session-newest/events?after=${timeline.seq}`)
    emit(stream('s3', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }))
    const { events, ids, cancel } = await readEvents(response, (events) => events.some((event) => event.type === 'block_delta'))
    await cancel()
    expect(events.find((event) => event.type === 'block_delta')).toMatchObject({ turnId: 'user-live', blockId: 'msg_live:0', append: 'lo' })
    expect(ids.map(Number).every((id) => id > timeline.seq)).toBe(true)
  })

  it('replays missed events to a client that resumes, and resets one it cannot', async () => {
    const { app, emit, state } = liveApp()
    state.runState = running
    emit(liveUser)
    const first = (await (await app.request('/api/v2/sessions/session-newest/timeline')).json()) as SessionTimelineV2
    emit(stream('s0', { type: 'message_start', message: { id: 'msg_live' } }))
    emit(stream('s1', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hi' } }))
    // Nobody is subscribed: the hub still follows (the timeline read created it), so a reconnect gets the change.
    const resumed = await readEvents(await app.request(`/api/v2/sessions/session-newest/events?after=${first.seq}`), (events) => events.some((event) => event.type === 'turn'))
    await resumed.cancel()
    expect(resumed.events.find((event) => event.type === 'turn')).toMatchObject({ turn: { turnId: 'user-live', blocks: [{ kind: 'user_message' }, { kind: 'assistant_text', text: 'Hi' }] } })

    const reset = await readEvents(await app.request('/api/v2/sessions/session-newest/events?after=0'), (events) => events.length > 0)
    await reset.cancel()
    expect(reset.events[0]?.type).toBe('reset')
  })

  it('patches a session and reports its state', async () => {
    const { app } = liveApp()
    const invalid = await app.request('/api/v2/sessions/session-newest', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'x' }) })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { code: 'invalid_session_update' } })
    const detail = (await (await app.request('/api/v2/sessions/session-newest')).json()) as { session: { id: string }; state: { phase: string } }
    expect(detail).toMatchObject({ session: { id: 'session-newest' }, state: { phase: 'idle' } })
  })
})
