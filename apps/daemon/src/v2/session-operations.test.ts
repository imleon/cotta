import { COMPOSER_IMAGE_MAX_BYTES, createTurnRequestSchema, type SessionContextUsage } from '@cotta/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../index.js'
import { IndexChangeNotifier } from '../index-change-notifier.js'
import { ProjectDirectoryUnavailableError, SessionTurnInProgressError } from '../live-turn-manager.js'
import { TranscriptUnavailableError } from '../session-raw-transcript-cache.js'
import { createTestApp, memorySettingsStore, memoryTranscriptIndex, memoryTurnOptionsStore, messages, modelCatalog, project, timelineState } from '../routes/project-routes-test-helpers.js'

afterEach(() => vi.restoreAllMocks())

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

describe('project session routes', () => {
  function deletionApp(close: () => Promise<boolean>, remove = vi.fn(async () => true), extra: Partial<Parameters<typeof createApp>[0]> = {}) {
    return createTestApp({}, messages, {
      liveTurnManager: {
        close,
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        listProjects: async () => ({ projects: [project], hasMore: false, nextCursor: null }),
        getProject: async () => project,
        listProjectSessions: async () => null,
        deleteSession: remove,
        renameSession: async () => false,
        forkSession: async () => null,
      },
      ...extra,
    })
  }

  it('waits for runtime exit before touching source files or derived stores', async () => {
    let finishClose!: (value: boolean) => void
    const close = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve
        }),
    )
    const remove = vi.fn(async () => true)
    const syncTranscriptIndex = vi.fn(async () => {})
    const request = deletionApp(close, remove, { syncTranscriptIndex }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(remove).not.toHaveBeenCalled()
    expect(syncTranscriptIndex).not.toHaveBeenCalled()
    finishClose(true)
    expect((await request).status).toBe(200)
    expect(remove).toHaveBeenCalledOnce()
    expect(syncTranscriptIndex).toHaveBeenCalledOnce()
  })

  it('keeps sources and derived data when runtime close fails', async () => {
    const close = vi.fn(async () => {
      throw new Error('child did not exit')
    })
    const remove = vi.fn(async () => true)
    const syncTranscriptIndex = vi.fn(async () => {})
    const response = await deletionApp(close, remove, { syncTranscriptIndex }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: { code: 'session_delete_runtime_close_failed' } })
    expect(remove).not.toHaveBeenCalled()
    expect(syncTranscriptIndex).not.toHaveBeenCalled()
  })

  it.each([
    { status: 'busy' as const, kind: null },
    { status: 'waiting' as const, kind: null },
    { status: 'idle' as const, kind: 'bg' },
  ])('rejects deletion for active external CLI $status/$kind without closing it', async (metadata) => {
    const close = vi.fn(async () => true)
    const remove = vi.fn(async () => true)
    const response = await deletionApp(close, remove, { claudeSessionRegistry: { cliSessionMetadata: () => ({ ...metadata, hasRunningShell: false, entrypoint: 'cli' }) } }).request(
      `/api/v2/sessions/session-newest`,
      { method: 'DELETE' },
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'session_externally_owned' } })
    expect(close).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('does not treat idle CLI metadata as an active writer', async () => {
    const remove = vi.fn(async () => true)
    const response = await deletionApp(async () => false, remove, {
      claudeSessionRegistry: { cliSessionMetadata: () => ({ status: 'idle', kind: null, hasRunningShell: false, entrypoint: 'cli' }) },
    }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(remove).toHaveBeenCalledOnce()
  })

  it('rechecks external ownership after waiting for runtime exit', async () => {
    let active = false
    const remove = vi.fn(async () => true)
    const response = await deletionApp(
      async () => {
        active = true
        return true
      },
      remove,
      { claudeSessionRegistry: { cliSessionMetadata: () => (active ? { status: 'busy', kind: null, hasRunningShell: false, entrypoint: 'cli' } : null) } },
    ).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(response.status).toBe(409)
    expect(remove).not.toHaveBeenCalled()
  })

  it('does not clean derived stores when source or subagent deletion fails', async () => {
    const remove = vi.fn(async () => {
      throw new Error('subagent removal denied')
    })
    const syncTranscriptIndex = vi.fn(async () => {})
    const response = await deletionApp(async () => true, remove, { syncTranscriptIndex }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(response.status).toBe(500)
    expect(syncTranscriptIndex).not.toHaveBeenCalled()
  })

  it('reports derived cleanup failures after source deletion rather than reporting success', async () => {
    const remove = vi.fn(async () => true)
    const response = await deletionApp(async () => true, remove, {
      syncTranscriptIndex: async () => {
        throw new Error('index cleanup failed')
      },
    }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: { code: 'session_delete_index_cleanup_failed' } })
    expect(remove).toHaveBeenCalledOnce()
  })

  it('publishes a timeline change and syncs existing runtime after updating session turn options', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(123)
    const turnOptionsStore = memoryTurnOptionsStore({ 'session-newest': { permissionMode: null, model: 'gateway/my-model', effort: 'high' } })
    const notifier = new IndexChangeNotifier()
    const publishSessionVersion = vi.spyOn(notifier, 'publishSessionVersion')
    const ensureRuntime = vi.fn()
    const syncExistingRuntimeOptions = vi.fn()
    const app = createApp({
      transcriptIndex: memoryTranscriptIndex(),
      turnOptionsStore,
      settingsStore: memorySettingsStore({ modelCatalog, defaultPermissionMode: 'acceptEdits' }),
      indexChangeNotifier: notifier,
      timelineVersionReader: () => 'timeline-canonical-v2',
      liveTurnManager: {
        ensureRuntime,
        syncExistingRuntimeOptions,
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    })

    const response = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'plan' }),
    })

    expect(response.status).toBe(200)
    expect(turnOptionsStore.getPrePlanPermissionMode('session-newest')).toBe('acceptEdits')
    expect(turnOptionsStore.observedAtMs).toEqual([123])
    expect(ensureRuntime).not.toHaveBeenCalled()
    expect(syncExistingRuntimeOptions).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', permissionMode: 'plan', model: 'gateway/my-model', effort: 'high' })
    expect(publishSessionVersion).toHaveBeenCalledWith(project.id, 'session-newest', 'timeline-canonical-v2')
  })

  it('does not report success when the turn-options write is rejected', async () => {
    const turnOptionsStore = memoryTurnOptionsStore({ 'session-newest': { permissionMode: 'default', model: null, effort: null } })
    turnOptionsStore.acceptWrites = false
    const app = createTestApp({}, messages, { turnOptionsStore })

    const response = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'plan' }),
    })

    expect(response.status).toBe(500)
    expect(turnOptionsStore.getSessionTurnOptions('session-newest')?.permissionMode).toBe('default')
  })

  it('keeps persisted turn options successful when runtime sync fails', async () => {
    const turnOptionsStore = memoryTurnOptionsStore({ 'session-newest': { permissionMode: 'default', model: 'gateway/my-model', effort: 'high' } })
    const notifier = new IndexChangeNotifier()
    const publishSessionVersion = vi.spyOn(notifier, 'publishSessionVersion')
    const syncExistingRuntimeOptions = vi.fn().mockRejectedValue(new Error('runtime unavailable'))
    const app = createApp({
      transcriptIndex: memoryTranscriptIndex(),
      turnOptionsStore,
      settingsStore: memorySettingsStore({ modelCatalog }),
      indexChangeNotifier: notifier,
      timelineVersionReader: () => 'timeline-canonical-v2',
      liveTurnManager: {
        ensureRuntime: () => {},
        syncExistingRuntimeOptions,
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    })

    const response = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'plan' }),
    })

    expect(response.status).toBe(200)
    expect(turnOptionsStore.getSessionTurnOptions('session-newest')?.permissionMode).toBe('plan')
    expect(syncExistingRuntimeOptions).toHaveBeenCalled()
    expect(publishSessionVersion).toHaveBeenCalledWith(project.id, 'session-newest', 'timeline-canonical-v2')
  })

  it('updates session permission independently from model and effort', async () => {
    const turnOptionsStore = memoryTurnOptionsStore({ 'session-newest': { permissionMode: 'default', model: 'gateway/my-model', effort: 'high' } })
    const app = createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      turnOptionsStore,
      settingsStore: memorySettingsStore({ modelCatalog }),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    })

    const permission = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionMode: 'plan' }),
    })
    expect(permission.status).toBe(200)
    expect(turnOptionsStore.getSessionTurnOptions('session-newest')).toEqual({ permissionMode: 'plan', model: 'gateway/my-model', effort: 'high' })

    const pair = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'no-effort-model', effort: 'high' }),
    })
    expect(pair.status).toBe(200)
    expect(turnOptionsStore.getSessionTurnOptions('session-newest')).toEqual({ permissionMode: 'plan', model: 'no-effort-model', effort: null })

    const halfPair = await app.request('/api/v2/sessions/session-newest', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gateway/my-model' }),
    })
    expect(halfPair.status).toBe(400)
    expect(await halfPair.json()).toMatchObject({ error: { code: 'invalid_session_update' } })
  })

  it('creates a session with turn options and no turnId', async () => {
    let received: unknown
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async (input) => {
          received = input
          return { sessionId: input.sessionId, userMessageUuid: input.userMessageUuid }
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      settingsStore: memorySettingsStore({ modelCatalog, defaultPermissionMode: 'plan', defaultModel: 'gateway/my-model', defaultEffort: 'xhigh' }),
      turnOptionsStore: memoryTurnOptionsStore({ '10000000-0000-4000-8000-000000000001': { permissionMode: 'default', model: 'default', effort: 'medium' } }),
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000001', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000001' }),
    })

    expect(response.status).toBe(202)
    expect(received).toMatchObject({
      projectId: project.id,
      sessionId: '10000000-0000-4000-8000-000000000001',
      resume: false,
      text: 'hello',
      userMessageUuid: '00000000-0000-4000-8000-000000000001',
      permissionMode: 'default',
      model: 'default',
      effort: 'medium',
    })
    expect(await response.json()).toEqual({
      projectId: project.id,
      sessionId: '10000000-0000-4000-8000-000000000001',
      userMessageUuid: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('passes image-only session turns to the live runtime', async () => {
    let received: unknown
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',
      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async (input) => {
          received = input
          return { sessionId: input.sessionId, userMessageUuid: input.userMessageUuid }
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: '10000000-0000-4000-8000-000000000005',
        images: [{ mediaType: 'image/png', data: png }],
        userMessageUuid: '00000000-0000-4000-8000-000000000005',
      }),
    })

    expect(response.status).toBe(202)
    expect(received).toMatchObject({
      projectId: project.id,
      sessionId: '10000000-0000-4000-8000-000000000005',
      resume: false,
      images: [{ mediaType: 'image/png', data: png }],
      userMessageUuid: '00000000-0000-4000-8000-000000000005',
    })
  })

  it('maps atomic foreground turn conflicts to HTTP 409', async () => {
    const response = await createTestApp({}, messages, {
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new SessionTurnInProgressError()
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
    }).request('/api/v2/sessions/session-newest/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000013' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'session_turn_in_progress' } })
  })

  it('rejects new-session turns owned by CLI metadata', async () => {
    const startTurn = vi.fn()
    const response = await createTestApp({}, messages, {
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn,
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeSessionRegistry: { cliSessionMetadata: () => ({ status: 'idle', hasRunningShell: true, kind: null, entrypoint: 'cli' }) },
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000007', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000007' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'session_externally_owned' } })
    expect(startTurn).not.toHaveBeenCalled()
  })

  it('rejects existing-session turns owned by CLI metadata', async () => {
    const startTurn = vi.fn()
    const response = await createTestApp({}, messages, {
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn,
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeSessionRegistry: { cliSessionMetadata: () => ({ status: 'busy', hasRunningShell: false, kind: null, entrypoint: 'cli' }) },
    }).request('/api/v2/sessions/session-newest/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000008' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'session_externally_owned' } })
    expect(startTurn).not.toHaveBeenCalled()
  })

  it('creates an existing-session turn with explicit default model and no effort', async () => {
    let received: unknown
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex('session-newest', 'canonical-project'),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async (input) => {
          received = input
          return { sessionId: input.sessionId ?? 'missing', userMessageUuid: input.userMessageUuid }
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000002' }),
    })

    expect(response.status).toBe(202)
    expect(received).toMatchObject({
      projectId: 'canonical-project',
      sessionId: 'session-newest',
      resume: true,
      text: 'hello',
      userMessageUuid: '00000000-0000-4000-8000-000000000002',
      permissionMode: 'default',
    })
    expect(await response.json()).toMatchObject({ projectId: 'canonical-project', sessionId: 'session-newest' })
    expect(received).toHaveProperty('model', 'default')
    expect(received).toHaveProperty('effort', 'medium')
  })

  it('accepts exactly 20 MiB of images without fully decoding them during request validation', () => {
    const bytes = Buffer.alloc(COMPOSER_IMAGE_MAX_BYTES)
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const data = bytes.toString('base64')
    const decode = vi.spyOn(globalThis, 'atob')

    expect(
      createTurnRequestSchema.safeParse({
        images: Array.from({ length: 4 }, () => ({ mediaType: 'image/png', data })),
        userMessageUuid: '00000000-0000-4000-8000-000000000009',
      }).success,
    ).toBe(true)
    expect(decode.mock.calls).toHaveLength(4)
    expect(decode.mock.calls.every(([value]) => value.length <= 16 && value.length < data.length)).toBe(true)
  })

  it('returns 413 before parsing oversized create-turn JSON on both routes', async () => {
    const app = createTestApp()
    for (const path of [`/api/v2/projects/${project.id}/sessions`, '/api/v2/sessions/session-newest/turns']) {
      const response = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(30 * 1024 * 1024 + 1) },
        body: '{',
      })
      expect(response.status).toBe(413)
      expect(await response.json()).toMatchObject({ error: { code: 'turn_request_too_large' } })
    }
  })

  it('returns 400 for invalid turn request bodies', async () => {
    const cases = [
      { path: `/api/v2/projects/${project.id}/sessions`, body: '{' },
      { path: `/api/v2/projects/${project.id}/sessions`, body: JSON.stringify({ text: '', userMessageUuid: 'not-a-uuid' }) },
      { path: '/api/v2/sessions/session-newest/turns', body: '{' },
      { path: '/api/v2/sessions/session-newest/turns', body: JSON.stringify({ text: '', userMessageUuid: 'not-a-uuid' }) },
      {
        path: '/api/v2/sessions/session-newest/turns',
        body: JSON.stringify({ images: [{ mediaType: 'image/png', data: 'aGVsbG8=' }], userMessageUuid: '00000000-0000-4000-8000-000000000010' }),
      },
      {
        path: '/api/v2/sessions/session-newest/turns',
        body: JSON.stringify({ text: '/compact', images: [{ mediaType: 'image/png', data: png }], userMessageUuid: '00000000-0000-4000-8000-000000000011' }),
      },
      {
        path: '/api/v2/sessions/session-newest/turns',
        body: JSON.stringify({
          images: Array.from({ length: 5 }, () => ({ mediaType: 'image/png', data: `iVBORw0KGgoA${'A'.repeat(5_592_396)}` })),
          userMessageUuid: '00000000-0000-4000-8000-000000000012',
        }),
      },
    ]

    for (const input of cases) {
      const response = await createTestApp().request(input.path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: input.body,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_turn_request' } })
    }
  })

  it('returns a conflict when starting a turn without its project directory', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new ProjectDirectoryUnavailableError()
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000002' }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'project_directory_unavailable' } })
  })

  it('rejects a body session id that differs from the existing-session path', async () => {
    const response = await createTestApp().request('/api/v2/sessions/session-newest/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000099', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000099' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'session_id_mismatch' } })
  })

  it('returns not found when creating a turn for an unknown session', async () => {
    const response = await createTestApp().request('/api/v2/sessions/session-missing/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000099' }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'session_not_found' } })
  })

  it('passes explicit default model and omits effort', async () => {
    let received: unknown
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async (input) => {
          received = input
          return { sessionId: input.sessionId ?? 'session-new', userMessageUuid: input.userMessageUuid }
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      settingsStore: memorySettingsStore({ modelCatalog }),
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000006', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000006', model: 'default', effort: 'default' }),
    })

    expect(response.status).toBe(202)
    expect(received).toMatchObject({
      projectId: project.id,
      text: 'hello',
      userMessageUuid: '00000000-0000-4000-8000-000000000006',
      permissionMode: 'default',
    })
    expect(received).toHaveProperty('model', 'default')
    expect(received).toHaveProperty('effort', 'medium')
  })

  it('rejects unsupported turn model', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('should not start')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      settingsStore: memorySettingsStore({ modelCatalog, defaultModel: 'gateway/my-model', defaultEffort: 'medium' }),
      turnOptionsStore: memoryTurnOptionsStore({ '10000000-0000-4000-8000-000000000003': { permissionMode: 'default', model: 'missing-model', effort: 'medium' } }),
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000003', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000003' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'unsupported_model' } })
  })

  it('rejects unsupported turn effort', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('should not start')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      settingsStore: memorySettingsStore({ modelCatalog, defaultModel: 'gateway/my-model', defaultEffort: 'medium' }),
      turnOptionsStore: memoryTurnOptionsStore({ '10000000-0000-4000-8000-000000000004': { permissionMode: 'default', model: 'no-effort-model', effort: 'high' } }),
    }).request(`/api/v2/projects/${project.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: '10000000-0000-4000-8000-000000000004', text: 'hello', userMessageUuid: '00000000-0000-4000-8000-000000000004' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'unsupported_effort' } })
  })

  it('closes but does not rebuild a runtime owned by an active CLI session', async () => {
    const restartRuntime = vi.fn().mockResolvedValue(false)
    const response = await createApp({
      timelineVersionReader: () => 'timeline-canonical-v2',
      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        hasRuntime: () => true,
        restartRuntime,
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeSessionRegistry: { cliSessionMetadata: () => ({ status: 'busy', hasRunningShell: false, kind: null, entrypoint: 'cli' }) },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/runtime/restart', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, restarted: false })
    expect(restartRuntime).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', permissionMode: 'default', rebuild: false })
  })

  it('interrupts a session without a turn id', async () => {
    let interruptedSessionId: string | null = null
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async (sessionId) => {
          interruptedSessionId = sessionId
          return true
        },
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/interrupt', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ interrupted: true })
    expect(interruptedSessionId).toBe('session-newest')
  })
  it('deletes an existing session after confirming the session id', async () => {
    const calls: string[] = []
    const close = vi.fn(async () => {
      calls.push('close')
      return true
    })
    const remove = vi.fn(async () => {
      calls.push('deleteSession')
      return true
    })
    const clearRuntimeTurnProjection = vi.fn(() => {
      calls.push('clearRuntimeTurnProjection')
    })
    const syncTranscriptIndex = vi.fn(async () => {
      calls.push('syncTranscriptIndex')
    })
    const publishChange = vi.fn(() => {
      calls.push('publishChange')
    })
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        close,
        clearRuntimeTurnProjection,
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        deleteSession: remove,
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      syncTranscriptIndex,
      indexChangeNotifier: {
        versionSnapshot: { epoch: '123e4567-e89b-12d3-a456-426614174000', projectsVersion: 0, projectVersions: [], sessionVersions: [], subagentVersions: [], sessionChanges: [] },
        subscribe: () => () => {},
        publishChange,
      },
    }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(close).toHaveBeenCalledWith('session-newest')
    expect(remove).toHaveBeenCalledWith(project.id, 'session-newest')
    expect(clearRuntimeTurnProjection).toHaveBeenCalledWith('session-newest')
    expect(syncTranscriptIndex).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', kind: 'removed' })
    expect(publishChange).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', kind: 'removed' })
    expect(calls).toEqual(['close', 'deleteSession', 'clearRuntimeTurnProjection', 'syncTranscriptIndex', 'publishChange'])
  })

  it('re-resolves transcript ownership before deleting', async () => {
    const initialIndex = memoryTranscriptIndex()
    let session = initialIndex.getSession('session-newest')!
    const transcriptSyncer = vi.fn(async () => {
      session = { ...session, currentProjectId: 'project-moved' }
    })
    const remove = vi.fn(async () => true)
    const response = await createTestApp({}, messages, {
      transcriptIndex: { getSession: (sessionId) => (sessionId === 'session-newest' ? session : null) },
      transcriptSyncer,
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        deleteSession: remove,
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })

    expect(response.status).toBe(404)
    expect(transcriptSyncer).toHaveBeenCalledWith(project.id, 'session-newest', timelineState.fileSize)
    expect(remove).not.toHaveBeenCalled()
  })

  it('reports when deletion fails after interrupting the running turn', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => ({ phase: 'running', activeUserMessageUuid: 'user-1', lastTurn: null }),
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        close: async () => true,
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
    }).request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'session_not_found_after_interrupt' } })
  })

  it('returns 404 when deleting an unknown session before closing runtime', async () => {
    const close = vi.fn(async () => true)
    const remove = vi.fn(async () => true)
    const syncTranscriptIndex = vi.fn(async () => {})
    const publishChange = vi.fn()
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        close,
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        deleteSession: remove,
        async renameSession() {
          return false
        },
        async forkSession() {
          return null
        },
      },
      syncTranscriptIndex,
      indexChangeNotifier: {
        versionSnapshot: { epoch: '123e4567-e89b-12d3-a456-426614174000', projectsVersion: 0, projectVersions: [], sessionVersions: [], subagentVersions: [], sessionChanges: [] },
        subscribe: () => () => {},
        publishChange,
      },
    }).request(`/api/v2/sessions/missing`, { method: 'DELETE' })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'session_not_found' } })
    expect(close).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(syncTranscriptIndex).not.toHaveBeenCalled()
    expect(publishChange).not.toHaveBeenCalled()
  })

  it('renames an existing session', async () => {
    const rename = vi.fn(async () => true)
    const syncTranscriptIndex = vi.fn(async () => {})
    const publishChange = vi.fn()
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return false
        },
        renameSession: rename,
        async forkSession() {
          return null
        },
      },
      syncTranscriptIndex,
      indexChangeNotifier: {
        versionSnapshot: { epoch: '123e4567-e89b-12d3-a456-426614174000', projectsVersion: 0, projectVersions: [], sessionVersions: [], subagentVersions: [], sessionChanges: [] },
        subscribe: () => () => {},
        publishChange,
      },
    }).request(`/api/v2/sessions/session-newest`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'New title' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ session: { id: 'session-newest' } })
    expect(rename).toHaveBeenCalledWith(project.id, 'session-newest', 'New title')
    expect(syncTranscriptIndex).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', kind: 'changed' })
    expect(publishChange).toHaveBeenCalledWith({ projectId: project.id, sessionId: 'session-newest', kind: 'changed' })
  })

  it('rejects an empty session title', async () => {
    const response = await createTestApp().request(`/api/v2/sessions/session-newest`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '   ' }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_session_update' } })
  })

  it('returns 404 when renaming an unknown session', async () => {
    const response = await createTestApp().request(`/api/v2/sessions/missing`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'New title' }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'session_not_found' } })
  })

  it.each(['none', 'search missing', 'search throws', 'sync', 'publish', 'all', 'sdk missing', 'sdk throws'] as const)(
    'keeps the authoritative rename result when post-processing fails: %s',
    async (failure) => {
      const calls: string[] = []
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const error = new Error('injected failure')
      const response = await createApp({
        timelineVersionReader: () => 'timeline-missing',

        transcriptIndex: memoryTranscriptIndex(),
        liveTurnManager: {
          ensureRuntime: () => {},
          sessionRunState: () => null,
          runtimeTurnProjection: () => null,
          clearRuntimeTurnProjection: () => {},
          startTurn: async () => {
            throw new Error('not implemented')
          },
          acknowledgeCompletedTurn: () => false,
          interrupt: async () => false,
          subscribe: () => () => {},
        },
        claudeCodeApi: {
          async listProjects() {
            return { projects: [project], hasMore: false, nextCursor: null }
          },
          async getProject() {
            return project
          },
          async listProjectSessions() {
            return null
          },
          async deleteSession() {
            return false
          },
          async renameSession() {
            calls.push('rename')
            if (failure === 'sdk throws') throw error
            return failure !== 'sdk missing'
          },
          async forkSession() {
            return null
          },
        },
        sessionSearchStore: {
          search: () => ({ query: '', results: [], totalSessions: 0, totalMatches: 0, hasMore: false, nextCursor: null }),
          updateTitle: (sessionId, title) => {
            calls.push(`search:${sessionId}:${title}`)
            if (failure === 'search throws' || failure === 'all') throw error
            return failure !== 'search missing'
          },
        },
        syncTranscriptIndex: async (input) => {
          calls.push(`sync:${input?.kind}:${input?.sessionId}`)
          if (failure === 'sync' || failure === 'all') throw error
        },
        indexChangeNotifier: {
          versionSnapshot: { epoch: '123e4567-e89b-12d3-a456-426614174000', projectsVersion: 0, projectVersions: [], sessionVersions: [], subagentVersions: [], sessionChanges: [] },
          subscribe: () => () => {},
          publishChange: () => {
            calls.push('publish')
            if (failure === 'publish' || failure === 'all') throw error
          },
        },
      }).request(`/api/v2/sessions/session-newest`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'New title' }),
      })

      if (failure === 'sdk missing' || failure === 'sdk throws') {
        expect(response.status).toBe(failure === 'sdk missing' ? 404 : 500)
        expect(await response.json()).toMatchObject({ error: { code: failure === 'sdk missing' ? 'session_not_found' : 'internal_error' } })
        expect(calls).toEqual(['rename'])
        expect(log).toHaveBeenCalledTimes(failure === 'sdk missing' ? 0 : 1)
        return
      }
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ session: { id: 'session-newest' } })
      expect(calls).toEqual(['rename', 'search:session-newest:New title', 'sync:changed:session-newest', 'publish'])
      const expectedLogs = [
        ...(['search missing', 'search throws', 'all'].includes(failure) ? ['session:rename search index update failed'] : []),
        ...(['sync', 'all'].includes(failure) ? ['session:rename index sync failed'] : []),
        ...(['publish', 'all'].includes(failure) ? ['session:rename notification failed'] : []),
      ]
      expect(log.mock.calls.map(([label]) => label)).toEqual(expectedLogs)
      for (const [, sessionId] of log.mock.calls) expect(sessionId).toBe('session-newest')
      expect(log.mock.calls.flat()).not.toContain('New title')
    },
  )

  it('rejects unsupported runtime effort', async () => {
    let ensured = false
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {
          ensured = true
        },
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return true
        },
        async renameSession() {
          return true
        },
        async forkSession() {
          return null
        },
      },
      settingsStore: memorySettingsStore({ modelCatalog }),
      turnOptionsStore: memoryTurnOptionsStore({ 'session-newest': { permissionMode: 'default', model: 'no-effort-model', effort: 'high' } }),
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'unsupported_effort' } })
    expect(ensured).toBe(false)
  })

  it('ensures runtime when ownership is available with no CLI metadata', async () => {
    let ensured: unknown
    const initializationResult = { models: [{ value: 'model-a' }], product: { source: 'sdk-init', flags: ['full'] } }
    const contextUsage = {
      model: 'model-a',
      categories: [{ name: 'Messages', tokens: 120, kind: 'used' }],
      totalTokens: 120,
      autoCompactThreshold: 160000,
      maxTokens: 200000,
      percentage: 0.06,
      updatedAtMs: 123,
    } satisfies SessionContextUsage
    const readContextUsage = vi.fn(async () => contextUsage)
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: (input) => {
          ensured = input
          return initializationResult
        },
        contextUsage: readContextUsage,
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return true
        },
        async renameSession() {
          return true
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(ensured).toMatchObject({ projectId: project.id, sessionId: 'session-newest', permissionMode: 'default' })
    expect(ensured).toHaveProperty('model', 'default')
    expect(ensured).toHaveProperty('effort', 'medium')
    expect(readContextUsage).toHaveBeenCalledWith('session-newest', true)
    expect(await response.json()).toEqual({
      ok: true,
      projectId: project.id,
      sessionId: 'session-newest',
      settings: { permissionMode: 'default', model: 'default', effort: 'medium' },
      initializationResult,
      contextUsage,
    })
  })

  it('re-resolves transcript ownership before initializing runtime', async () => {
    const initialIndex = memoryTranscriptIndex()
    let session = initialIndex.getSession('session-newest')!
    const transcriptSyncer = vi.fn(async () => {
      session = { ...session, currentProjectId: 'project-moved' }
    })
    const ensureRuntime = vi.fn()
    const response = await createTestApp({}, messages, {
      transcriptIndex: { getSession: (sessionId) => (sessionId === 'session-newest' ? session : null) },
      transcriptSyncer,
      liveTurnManager: {
        ensureRuntime,
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(transcriptSyncer).toHaveBeenCalledWith(project.id, 'session-newest', timelineState.fileSize)
    expect(ensureRuntime).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-moved', sessionId: 'session-newest' }))
  })

  it('returns a conflict when the project directory is unavailable', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {
          throw new ProjectDirectoryUnavailableError()
        },
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return true
        },
        async renameSession() {
          return true
        },
        async forkSession() {
          return null
        },
      },
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'project_directory_unavailable' } })
  })

  it('skips runtime ensure for background CLI sessions', async () => {
    let ensured = false
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {
          ensured = true
        },
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return true
        },
        async renameSession() {
          return true
        },
        async forkSession() {
          return null
        },
      },
      claudeSessionRegistry: {
        cliSessionMetadata: () => ({ status: 'idle', hasRunningShell: false, kind: 'bg', entrypoint: 'cli' }),
      },
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(ensured).toBe(false)
    expect(await response.json()).toMatchObject({ initializationResult: null })
  })

  it('does not ensure runtime for CLI idle sessions with a background shell', async () => {
    let ensured = false
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {
          ensured = true
        },
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
      claudeCodeApi: {
        async listProjects() {
          return { projects: [project], hasMore: false, nextCursor: null }
        },
        async getProject() {
          return project
        },
        async listProjectSessions() {
          return null
        },
        async deleteSession() {
          return true
        },
        async renameSession() {
          return true
        },
        async forkSession() {
          return null
        },
      },
      claudeSessionRegistry: {
        cliSessionMetadata: () => ({ status: 'idle', hasRunningShell: true, kind: null, entrypoint: 'cli' }),
      },
    }).request('/api/v2/sessions/session-newest/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(200)
    expect(ensured).toBe(false)
    expect(await response.json()).toMatchObject({ initializationResult: null })
  })

  it('returns 404 when ensuring runtime for an unknown session', async () => {
    const response = await createTestApp().request('/api/v2/sessions/missing/runtime/ensure', { method: 'POST' })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'session_not_found' } })
  })

  it('answers pending tool approvals', async () => {
    const answer = vi.fn(() => ({ status: 'answered' as const }))
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToPermission: answer,
      },
    }).request('/api/v2/sessions/session-live/permissions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, status: 'answered' })
    expect(answer).toHaveBeenCalledWith('session-live', 'req-1', { decision: 'allow' })
  })

  it('answers pending user questions', async () => {
    const answer = vi.fn(() => ({ status: 'answered' as const }))
    const app = createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToQuestion: answer,
      },
    })
    const decision = { behavior: 'completed', toolUseID: 'tool-1', answers: { 'Ship?': 'API, observability, logs' }, annotations: { 'Ship?': { preview: 'release', notes: 'today' } } }
    const response = await app.request('/api/v2/sessions/session-live/questions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(decision),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, status: 'answered' })
    expect(answer).toHaveBeenCalledWith('session-live', 'req-1', decision)
  })

  it('rejects invalid and stale question decisions', async () => {
    const app = createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToQuestion: () => null,
      },
    })
    const invalid = await app.request('/api/v2/sessions/session-live/questions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ behavior: 'completed', updatedInput: {} }),
    })
    const stale = await app.request('/api/v2/sessions/session-live/questions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ behavior: 'cancelled', toolUseID: 'tool-1' }),
    })

    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ error: { code: 'invalid_question_decision' } })
    expect(stale.status).toBe(404)
    expect(await stale.json()).toMatchObject({ error: { code: 'question_request_not_found' } })
  })

  it('does not persist predicted permission mode before the SDK confirms it', async () => {
    const turnOptionsStore = memoryTurnOptionsStore()
    const notifier = new IndexChangeNotifier()
    const publishChange = vi.spyOn(notifier, 'publishChange')
    const response = await createApp({
      transcriptIndex: memoryTranscriptIndex(),
      turnOptionsStore,
      indexChangeNotifier: notifier,
      timelineVersionReader: () => 'timeline-canonical-v2',
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToPermission: () => ({ status: 'answered' }),
      },
    }).request('/api/v2/sessions/session-newest/permissions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'allow_suggestion' }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, status: 'answered' })
    expect(turnOptionsStore.getSessionTurnOptions('session-newest')).toBeNull()
    expect(publishChange).not.toHaveBeenCalled()
  })

  it('returns 400 for obsolete SDK-shaped permission decisions', async () => {
    const answer = vi.fn()
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToPermission: answer,
      },
    }).request('/api/v2/sessions/session-live/permissions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'userSettings' }] }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_permission_decision' } })
    expect(answer).not.toHaveBeenCalled()
  })

  it('returns 404 when rename or delete targets a transcript unavailable on disk', async () => {
    const app = createApp({
      timelineVersionReader: () => 'timeline-missing',
      transcriptIndex: memoryTranscriptIndex(),
      transcriptSyncer: async (_projectId, sessionId) => {
        throw new TranscriptUnavailableError(sessionId)
      },
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
      },
    })

    const rename = await app.request(`/api/v2/sessions/missing-session`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    })
    expect(rename.status).toBe(404)
    expect(await rename.json()).toMatchObject({ error: { code: 'session_not_found' } })

    const del = await app.request(`/api/v2/sessions/session-newest`, { method: 'DELETE' })
    expect(del.status).toBe(404)
    expect(await del.json()).toMatchObject({ error: { code: 'session_not_found' } })
  })

  it('returns 404 for stale tool approvals', async () => {
    const response = await createApp({
      timelineVersionReader: () => 'timeline-missing',

      transcriptIndex: memoryTranscriptIndex(),
      liveTurnManager: {
        ensureRuntime: () => {},
        sessionRunState: () => null,
        runtimeTurnProjection: () => null,
        clearRuntimeTurnProjection: () => {},
        startTurn: async () => {
          throw new Error('not implemented')
        },
        acknowledgeCompletedTurn: () => false,
        interrupt: async () => false,
        subscribe: () => () => {},
        respondToPermission: () => null,
      },
    }).request('/api/v2/sessions/session-live/permissions/req-1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'permission_request_not_found' } })
  })
})
