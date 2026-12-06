import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get as httpGet } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeCliStatusSchema } from '@cotta/shared'
import { healthV2Schema, machineInfoV2Schema } from '@cotta/shared/v2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAuth } from './auth.js'
import { forceCloseOwnedClaudeProcesses } from './claude-cli/query.js'
import { ClaudeCliReadiness } from './claude-cli/readiness.js'
import { type ClaudeSessionRegistryChange, type CliSessionMetadata, createClaudeSessionRegistry } from './claude-session-registry.js'
import { createCottaDatabase } from './database.js'
import { closeDaemon, closeServerResources, createApp, shutdownServer, subscribeCliSessionOwnership } from './index.js'
import type { TranscriptIndexStore } from './transcript-index-store.js'
import { TurnOptionsStore } from './turn-options-store.js'

vi.mock('./claude-cli/query.js', () => ({ forceCloseOwnedClaudeProcesses: vi.fn() }))

function emptyTranscriptIndex(): Pick<TranscriptIndexStore, 'getSession' | 'getProject' | 'listProjectsPage' | 'listProjectSessionsPage'> {
  return {
    getSession: () => null,
    getProject: () => null,
    listProjectsPage: () => ({ items: [], hasMore: false, nextKey: null }),
    listProjectSessionsPage: () => ({ items: [], hasMore: false, nextKey: null, defaultSessionId: null }),
  }
}

function memorySettingsStore() {
  return {
    getAll: () => ({}),
    setMany() {},
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('CLI session ownership subscription', () => {
  it('releases stale cotta ownership through registry notifications without changing transcript history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cotta-stale-ownership-'))
    const sessionId = '12345678-1234-4123-8123-123456789abc'
    const projectId = Buffer.from('/repo/a').toString('base64url')
    const recordPath = join(root, '101.json')
    const transcriptPath = join(root, `${sessionId}.jsonl`)
    const history = '{"type":"user","message":{"content":"hi"}}\n'
    writeFileSync(transcriptPath, history)
    writeFileSync(recordPath, JSON.stringify({ pid: 101, sessionId, cwd: '/repo/a', entrypoint: 'cotta', status: 'busy' }))
    let now = 0
    let alive = true
    const registry = await createClaudeSessionRegistry({
      sessionsDir: root,
      now: () => now,
      isOwnedProcess: () => false,
      checkProcess: () => {
        if (!alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      },
    })
    const database = createCottaDatabase(':memory:')
    const rebuildRuntimeAfterCliIdle = vi.fn().mockResolvedValue(true)
    const closeForExternalOwner = vi.fn().mockResolvedValue(true)
    const publishChange = vi.fn()
    const unsubscribe = subscribeCliSessionOwnership({
      claudeSessionRegistry: registry,
      liveTurnManager: { closeForExternalOwner, rebuildRuntimeAfterCliIdle },
      rawTranscriptCoordinator: { signalSession: vi.fn(), syncForRead: vi.fn().mockResolvedValue(undefined) },
      rawTranscriptCache: { index: { getSession: () => ({ currentProjectId: projectId }) as never } },
      indexChangeNotifier: { publishChange },
      timelineVersion: () => 'v1',
      syncTranscriptIndex: vi.fn().mockResolvedValue(undefined),
      settingsStore: memorySettingsStore() as never,
      turnOptionsStore: new TurnOptionsStore(database),
    })
    try {
      expect(registry.cliSessionMetadata(sessionId)?.status).toBe('busy')
      writeFileSync(recordPath, JSON.stringify({ pid: 101, sessionId, cwd: '/repo/a', entrypoint: 'cotta', status: 'busy', updatedAt: 1 }))
      await vi.waitFor(() => expect(closeForExternalOwner).toHaveBeenCalledWith(sessionId))
      alive = false
      now = 30_000
      await registry.revalidateIfDue()
      await vi.waitFor(() => expect(rebuildRuntimeAfterCliIdle).toHaveBeenCalledOnce())
      expect(registry.cliSessionMetadata(sessionId)).toBeNull()
      expect(rebuildRuntimeAfterCliIdle.mock.calls[0]?.[0].hasCliOwnership()).toBe(false)
      expect(publishChange).toHaveBeenCalled()
      expect(() => readFileSync(recordPath)).toThrow()
      expect(readFileSync(transcriptPath, 'utf8')).toBe(history)
    } finally {
      unsubscribe()
      await registry.close()
      database.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('waits for CLI metadata removal before rebuilding a previously opened runtime', async () => {
    const listeners: Array<(change: ClaudeSessionRegistryChange) => void> = []
    let metadata: CliSessionMetadata | null = { status: 'busy', hasRunningShell: false, kind: null, entrypoint: 'cli' }
    const rebuildRuntimeAfterCliIdle = vi.fn().mockResolvedValue(true)
    const closeForExternalOwner = vi.fn().mockResolvedValue(true)
    const database = createCottaDatabase(':memory:')
    const turnOptionsStore = new TurnOptionsStore(database)
    const sessionId = '12345678-1234-4123-8123-123456789abc'
    const projectId = Buffer.from('/repo/a').toString('base64url')
    const session = { currentProjectId: projectId }
    const unsubscribe = subscribeCliSessionOwnership({
      claudeSessionRegistry: {
        subscribe: (next) => {
          listeners.push(next)
          return vi.fn()
        },
        cliSessionMetadata: () => metadata,
      },
      liveTurnManager: { closeForExternalOwner, rebuildRuntimeAfterCliIdle },
      rawTranscriptCoordinator: { signalSession: vi.fn(), syncForRead: vi.fn().mockResolvedValue(undefined) },
      rawTranscriptCache: { index: { getSession: () => session as never } },
      indexChangeNotifier: { publishChange: vi.fn() },
      timelineVersion: () => 'v1',
      syncTranscriptIndex: vi.fn().mockResolvedValue(undefined),
      settingsStore: memorySettingsStore() as never,
      turnOptionsStore,
    })

    listeners[0]?.({ changedSessions: [{ sessionId, cwd: '/repo/a' }], activeSessionIds: [sessionId], idleSessionIds: [] })
    await vi.waitFor(() => expect(closeForExternalOwner).toHaveBeenCalledWith(sessionId))
    metadata = { status: 'idle', hasRunningShell: false, kind: null, entrypoint: 'cli' }
    listeners[0]?.({ changedSessions: [{ sessionId, cwd: '/repo/a' }], activeSessionIds: [], idleSessionIds: [sessionId] })
    await Promise.resolve()
    expect(rebuildRuntimeAfterCliIdle).not.toHaveBeenCalled()

    metadata = null
    listeners[0]?.({ changedSessions: [{ sessionId, cwd: '/repo/a' }], activeSessionIds: [], idleSessionIds: [] })
    await vi.waitFor(() => expect(rebuildRuntimeAfterCliIdle).toHaveBeenCalledOnce())
    expect(rebuildRuntimeAfterCliIdle.mock.calls[0]?.[0].hasCliOwnership()).toBe(false)
    listeners[0]?.({ changedSessions: [{ sessionId: 'other-session', cwd: '/repo/a' }], activeSessionIds: [], idleSessionIds: [] })
    await Promise.resolve()
    expect(rebuildRuntimeAfterCliIdle).toHaveBeenCalledOnce()

    unsubscribe()
    database.close()
  })
})

describe('server shutdown', () => {
  it('finishes promptly while an App holds an event stream open', async () => {
    // An SSE response that never ends, as the App's live stream does.
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(': open\n\n')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await new Promise<void>((resolve) => httpGet({ host: '127.0.0.1', port, path: '/events' }, () => resolve()).on('error', () => {}))
    const exited = new Promise<number>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => resolve(code ?? 0)) as never)
    })
    const closeResources = vi.fn().mockResolvedValue(undefined)
    const started = Date.now()
    try {
      shutdownServer(server, closeResources)
      expect(closeResources).toHaveBeenCalledOnce()
      expect(await exited).toBe(0)
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      vi.mocked(process.exit).mockRestore()
    }
  })

  it('closes the core without waiting for the direct listener', async () => {
    const order: string[] = []
    const core = { close: vi.fn(async () => void order.push('core')) }
    let releaseListener!: () => void
    const directListener = {
      close: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseListener = resolve
          }),
      ),
    }
    const closing = closeDaemon({ core, directListener })
    // The core (which lets busy Claude Code sessions go) has closed while the listener still hangs.
    await vi.waitFor(() => expect(order).toEqual(['core']))
    releaseListener()
    await closing
  })

  it.skipIf(process.platform !== 'linux')(
    'reaps isolated CLI and tool processes before the real parent hard exit',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'cotta-shutdown-'))
      let external: ChildProcess | undefined
      let parent: ChildProcess | undefined
      const pids: number[] = []
      try {
        const fakeCli = `#!${process.execPath}
      const {spawn}=require('node:child_process');
      const tool=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
      process.on('SIGTERM',()=>{});setInterval(()=>{},1000);
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const frame=JSON.parse(line);
        process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{models:[],toolPid:tool.pid}}})+'\\n');
      });
    `
        writeFileSync(join(root, 'claude'), fakeCli, { mode: 0o700 })
        const parentScript = join(root, 'parent.mjs')
        writeFileSync(
          parentScript,
          `
      import {query} from ${JSON.stringify(new URL('./claude-cli/query.ts', import.meta.url).href)};
      import {shutdownServer} from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
      import {closeServerResources} from ${JSON.stringify(new URL('./core.ts', import.meta.url).href)};
      const active=query({prompt:(async function*(){})(),options:{cwd:${JSON.stringify(root)}}});
      const closing=query({prompt:(async function*(){})(),options:{cwd:${JSON.stringify(root)}}});
      const catalogs=await Promise.all([active.initializationResult(),closing.initializationResult()]);
      process.send({pids:[active.pid,closing.pid,...catalogs.map(c=>c.toolPid)]});
      void closing.close();
      const close=()=>{};
      shutdownServer({close}, () => closeServerResources({
        liveTurnManager:{closeAll:()=>new Promise(()=>{})},
        indexChangeNotifier:{close},rawTranscriptCoordinator:{close},turnMetaStore:{close},cottaDb:{close}
      }));
    `,
        )
        const loader = createRequire(import.meta.url).resolve('tsx')
        external = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true })
        const externalPid = external.pid!
        parent = spawn(process.execPath, ['--import', loader, parentScript], {
          env: { ...process.env, PATH: `${root}:${process.env.PATH}`, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.dev.json', import.meta.url)) },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        })
        const exited = once(parent, 'exit')
        let stderr = ''
        parent.stderr?.on('data', (chunk) => {
          stderr += chunk.toString()
        })
        parent.on('message', (message) => {
          pids.push(...(message as { pids: number[] }).pids)
        })
        expect(await exited, stderr).toEqual([0, null])
        expect(pids).toHaveLength(4)
        for (const pid of pids) {
          await vi.waitFor(() => {
            try {
              expect(readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2]).toBe('Z')
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
          })
        }
        expect(() => process.kill(externalPid, 0)).not.toThrow()
      } finally {
        if (parent && parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
        external?.kill('SIGKILL')
        for (const pid of pids.slice(0, 2)) {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch (error) {
            expect((error as NodeJS.ErrnoException).code).toBe('ESRCH')
          }
        }
        rmSync(root, { recursive: true, force: true })
      }
    },
    15_000,
  )

  it.each(['deadline', 'graceful'] as const)('synchronously reaps owned CLI processes before %s exit, only once', async (mode) => {
    vi.useFakeTimers()
    const calls: string[] = []
    vi.mocked(forceCloseOwnedClaudeProcesses).mockImplementation(() => {
      calls.push('kill')
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      calls.push('exit')
      return undefined as never
    })
    let release!: () => void
    const resourcesClosed = new Promise<void>((resolve) => {
      release = resolve
    })
    const close = vi.fn()
    try {
      shutdownServer({ close: (done) => done() }, () =>
        closeServerResources({
          liveTurnManager: { closeAll: () => resourcesClosed },
          indexChangeNotifier: { close },
          rawTranscriptCoordinator: { close },
          turnMetaStore: { close },
          cottaDb: { close },
        }),
      )
      expect(calls).toEqual([])
      if (mode === 'deadline') {
        await vi.advanceTimersByTimeAsync(3_999)
        expect(calls).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        expect(calls).toEqual(['kill', 'exit'])
        expect(close).not.toHaveBeenCalled()
      }
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual(['kill', 'exit'])
      await vi.advanceTimersByTimeAsync(3_000)
      expect(calls).toEqual(['kill', 'exit'])
    } finally {
      release()
      exit.mockRestore()
      vi.mocked(forceCloseOwnedClaudeProcesses).mockReset()
      vi.useRealTimers()
    }
  })
})

describe('server resources', () => {
  it('waits for CLI processes to exit before closing transcript resources', async () => {
    let release!: () => void
    const exited = new Promise<void>((resolve) => {
      release = resolve
    })
    const close = vi.fn()
    const closing = closeServerResources({
      liveTurnManager: { closeAll: () => exited },
      indexChangeNotifier: { close },
      rawTranscriptCoordinator: { close },
      turnMetaStore: { close },
      cottaDb: { close },
    })
    await Promise.resolve()
    expect(close).not.toHaveBeenCalled()
    release()
    await closing
    expect(close).toHaveBeenCalledTimes(4)
  })

  it('waits for registry close before closing SQLite', async () => {
    const calls: string[] = []
    let resolveRegistry!: () => void
    const registryClosed = new Promise<void>((resolve) => {
      resolveRegistry = resolve
    })
    const closing = closeServerResources({
      liveTurnManager: {
        closeAll: () => {
          calls.push('live')
        },
      },
      unsubscribeRegistry: () => {
        calls.push('unsubscribe')
      },
      indexChangeNotifier: {
        close: () => {
          calls.push('notifier')
        },
      },
      rawTranscriptCoordinator: {
        close: async () => {
          calls.push('coordinator')
        },
      },
      turnMetaStore: {
        close: () => {
          calls.push('turn-meta')
        },
      },
      claudeSessionRegistry: {
        close: async () => {
          calls.push('registry')
          await registryClosed
        },
      },
      cottaDb: {
        close: () => {
          calls.push('db')
        },
      },
    })

    await Promise.resolve()
    expect(calls).toContain('notifier')
    expect(calls).not.toContain('coordinator')
    expect(calls).not.toContain('db')

    resolveRegistry()
    await closing
    // No registry change can start a runtime while they close.
    expect(calls.indexOf('unsubscribe')).toBeLessThan(calls.indexOf('live'))
    expect(calls.indexOf('registry')).toBeLessThan(calls.indexOf('coordinator'))
    expect(calls.at(-1)).toBe('db')
  })
})

describe('server routes', () => {
  it('uses its transcript index for the default project API', async () => {
    const project = { projectId: 'project-1', projectPath: '/repo/cotta', lastActivityAtMs: 123 }
    const session = {
      sessionId: 'session-1',
      currentProjectId: project.projectId,
      currentCwd: project.projectPath,
      transcriptPath: '/tmp/session-1.jsonl',
      fileSize: 1,
      fileMtimeMs: 123,
      lastVisibleMessageAtMs: 123,
      customTitle: 'Session title',
      aiTitle: null,
      lastPrompt: null,
      summaryHint: null,
      firstPrompt: null,
      firstPromptLocked: null,
      commandFallback: null,
      gitBranch: null,
      isSidechain: false,
      entrypoint: null,
      sessionKind: null,
      taskSnapshot: null,
      taskSnapshotVersion: null,
      taskSnapshotUpdatedAtMs: null,
      isValidSessionId: true,
    }
    const app = createApp({
      transcriptIndex: {
        getSession: (sessionId) => (sessionId === session.sessionId ? session : null),
        getProject: (projectId) => (projectId === project.projectId ? project : null),
        listProjectsPage: () => ({ items: [project], hasMore: false, nextKey: null }),
        listProjectSessionsPage: () => ({ items: [session], hasMore: false, nextKey: null, defaultSessionId: session.sessionId }),
      },
      timelineVersionReader: () => 'timeline-version',
    })

    expect(await (await app.request('/api/v2/projects')).json()).toEqual({
      items: [{ id: 'project-1', name: 'cotta', path: '/repo/cotta', lastActivityAt: 123 }],
    })
    expect(await (await app.request('/api/v2/projects/project-1/sessions')).json()).toMatchObject({
      project: { id: 'project-1' },
      items: [{ id: 'session-1', title: 'Session title' }],
    })
  })

  it('returns the service health payload with a request ID', async () => {
    const response = await createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing' }).request('/api/v2/machine/health', {
      headers: { 'X-Request-Id': 'health-request-1' },
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('X-Request-Id')).toBe('health-request-1')
    expect(healthV2Schema.parse(await response.json())).toMatchObject({ ok: true, apiVersions: [2] })
  })

  // The one contract no release may break (docs/next-generation/machine-lifecycle.md): apps tell a daemon too old or
  // too new by it, before they can authenticate, so it answers anyone and always carries these two fields.
  it('keeps health public, with the version and the API versions', async () => {
    const app = createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing', auth: createAuth() })
    const response = await app.request('/api/v2/machine/health')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { version: unknown; apiVersions: unknown }
    expect(typeof body.version).toBe('string')
    expect(Array.isArray(body.apiVersions) && body.apiVersions.every((value) => Number.isInteger(value))).toBe(true)
  })

  it('serves machine info including the system Claude Code CLI version', async () => {
    const claudeCli = new ClaudeCliReadiness(async () => ({ path: '/usr/local/bin/claude', output: '2.1.322 (Claude Code)' }))
    const response = await createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing', claudeCli }).request('/api/v2/machine/info')
    expect(response.status).toBe(200)
    const info = machineInfoV2Schema.parse(await response.json())
    expect(info.version).toMatch(/\d/)
    expect(info.apiVersions).toEqual([2])
    expect(info.claudeCli).toMatchObject({ state: 'ready', version: '2.1.322' })
  })

  it('reports an unavailable CLI without inventing a version', async () => {
    const claudeCli = new ClaudeCliReadiness(async () => null)
    const response = await createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing', claudeCli }).request('/api/v2/machine/info')
    expect(response.status).toBe(200)
    expect(machineInfoV2Schema.parse(await response.json()).claudeCli).toMatchObject({ state: 'not_found' })
  })

  it('reports the machine CLI and rechecks it on request', async () => {
    const probe = vi.fn<() => Promise<{ path: string; output: string } | null>>().mockResolvedValue(null)
    const app = createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing', claudeCli: new ClaudeCliReadiness(probe) })
    expect(machineInfoV2Schema.parse(await (await app.request('/api/v2/machine/info')).json()).claudeCli.state).toBe('not_found')
    probe.mockResolvedValue({ path: '/bin/claude', output: '2.1.0 (Claude Code)' })
    const rechecked = await app.request('/api/v2/machine/cli/recheck', { method: 'POST' })
    expect(claudeCliStatusSchema.parse(await rechecked.json())).toMatchObject({ state: 'ready', version: '2.1.0' })
  })

  it('keeps machine info behind auth while health stays public', async () => {
    const app = createApp({
      transcriptIndex: emptyTranscriptIndex(),
      timelineVersionReader: () => 'timeline-missing',
      auth: createAuth(),
    })
    expect((await app.request('/api/v2/machine/health')).status).toBe(200)
    expect((await app.request('/api/v2/machine/info')).status).toBe(401)
  })

  it('generates a request ID and returns structured errors for uncaught failures', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = createApp({ transcriptIndex: emptyTranscriptIndex(), timelineVersionReader: () => 'timeline-missing' })
    app.get('/uncaught-test', () => {
      throw new Error('database offline')
    })
    const response = await app.request('/uncaught-test')
    const body = (await response.json()) as { error: string; requestId: string }

    expect(response.status).toBe(500)
    expect(body.error).toBe('internal_server_error')
    expect(body.requestId).toBeTruthy()
    expect(response.headers.get('X-Request-Id')).toBe(body.requestId)
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'http_request_error',
      requestId: body.requestId,
      method: 'GET',
      path: '/uncaught-test',
      error: { name: 'Error', message: 'database offline' },
    })
  })

  it('rejects protected API requests without a trusted client', async () => {
    const response = await createApp({
      transcriptIndex: emptyTranscriptIndex(),
      timelineVersionReader: () => 'timeline-missing',
      auth: createAuth(),
    }).request('/api/v2/projects')
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'unauthorized' } })
  })
})
