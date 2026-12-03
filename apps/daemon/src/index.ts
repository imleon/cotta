import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type DirectPairResponse, settingsResponseSchema } from '@cotta/shared'
import { createAdaptorServer } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { requestId } from 'hono/request-id'
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'
import { type CottaAuth, createAuth, noopAuth } from './auth.js'
import { forceCloseOwnedClaudeProcesses } from './claude-cli/query.js'
import { type ClaudeCliReadiness, claudeCliReadiness } from './claude-cli/readiness.js'
import { type ClaudeCodeApi, createClaudeCodeApi } from './claude-code-api.js'
import type { createClaudeSessionRegistry } from './claude-session-registry.js'
import type { ClientAuthenticator } from './client-auth.js'
import { readMachineRecord } from './cloud-registration.js'
import { createCottaCore, createSessionMutationTarget } from './core.js'
import { acquireServerLock, cottaVersion, serverUrl, writePidRecord } from './cotta-home.js'
import { DirectListener, directGuard, isDirectRequest, loadOrCreateDirectCertificate } from './direct-listener.js'
import { type DirectPairing, registerDirectPairRoute } from './direct-pairing.js'
import { registerDirectoryRoutes } from './directory-routes.js'
import { loadEnvironmentAtStart } from './environment.js'
import { type IndexChangeInput, IndexChangeNotifier } from './index-change-notifier.js'
import { LiveTurnManager } from './live-turn-manager.js'
import { registerMachineUpdateRoutes, runsAsService } from './machine-update.js'
import { defaultModelCatalogProvider, type ModelCatalogProvider } from './model-catalog.js'
import { ProjectFilesWatcherRegistry } from './project-files-watcher-registry.js'
import type { RequestLedger } from './request-ledger.js'
import { registerHealthRoute } from './routes/health.js'
import { registerProjectFileRoutes } from './routes/project-files.js'
import {
  type ProjectRoutesLiveTurnManager,
  type ProjectRoutesRawTranscriptCache,
  type ProjectRoutesSessionSearchReady,
  type ProjectRoutesSessionSearchStore,
  type ProjectRoutesTimelineMetadataReader,
  type ProjectRoutesTranscriptSyncer,
  registerProjectRoutes,
} from './routes/projects.js'
import { type createRemoteBotStore, type RemoteBotConnectionStatus, type RemoteBotProjectExists, type RemoteBotReconcile, registerRemoteBotRoutes } from './routes/remote-bot-routes.js'
import { registerShareAdminRoutes, registerShareRoutes } from './routes/share-routes.js'
import { registerTokenUsageRoutes } from './routes/token-usage-routes.js'
import { startLine, stopLine, timestampServerLog } from './server-log.js'
import type { SessionContextUsageStore } from './session-context-usage-store.js'
import type { SessionPinStore } from './session-pin-store.js'
import type { SessionSubagentStore } from './session-subagent-store.js'
import { SessionWatcherRegistry } from './session-watcher-registry.js'
import type { SettingsStore } from './settings-store.js'
import type { ShareStore } from './share-store.js'
import { ensureGithubConfig } from './startup-config.js'
import type { TerminalRegistry } from './terminal-registry.js'
import { attachTerminalWebSocket, registerTerminalRoutes } from './terminal-websocket.js'
import type { TokenUsageStore } from './token-usage-store.js'
import type { TranscriptIndexStore } from './transcript-index-store.js'
import { readSettings } from './turn-options.js'
import type { TurnOptionsStore } from './turn-options-store.js'

// Existing importers (tests, scripts) keep resolving these from the server entry.
export { closeServerResources, createSessionMutationTarget, subscribeCliSessionOwnership } from './core.js'

setGlobalDispatcher(new EnvHttpProxyAgent())

type CreateAppOptions = {
  timelineVersionReader: (projectId: string, sessionId: string) => string
  liveTurnManager?: ProjectRoutesLiveTurnManager
  indexChangeNotifier?: Pick<IndexChangeNotifier, 'versionSnapshot' | 'subscribe' | 'publishChange'> &
    Partial<Pick<IndexChangeNotifier, 'snapshot' | 'observeSession' | 'publishSessionVersion' | 'publishSubagentChange'>>
  selectedSessionVersionReader?: (projectId: string, sessionId: string) => string | null
  refreshTaskSnapshot?: (sessionId: string, projectId?: string) => Promise<unknown>
  refreshSubagentIndex?: (sessionId: string) => Promise<boolean>
  subagentStore?: SessionSubagentStore
  sessionWatcherRegistry?: Pick<SessionWatcherRegistry, 'acquireTask' | 'acquireSubagent'>
  syncTranscriptIndex?: (input?: IndexChangeInput) => Promise<void>
  modelCatalogProvider?: ModelCatalogProvider
  settingsStore?: SettingsStore
  turnOptionsStore?: TurnOptionsStore
  sessionContextUsageStore?: SessionContextUsageStore
  sessionPinStore?: SessionPinStore
  claudeSessionRegistry?: Pick<Awaited<ReturnType<typeof createClaudeSessionRegistry>>, 'cliSessionMetadata'>
  timelineMetadataReader?: ProjectRoutesTimelineMetadataReader
  transcriptSyncer?: ProjectRoutesTranscriptSyncer
  rawTranscriptCache?: ProjectRoutesRawTranscriptCache
  sessionSearchStore?: ProjectRoutesSessionSearchStore
  sessionSearchReady?: ProjectRoutesSessionSearchReady
  auth?: CottaAuth
  tokenUsageStore?: TokenUsageStore
  tokenUsageReady?: () => Promise<void>
  tokenUsageRefresh?: () => Promise<void>
  projectFilesWatcherRegistry?: Pick<ProjectFilesWatcherRegistry, 'acquire'>
  terminalRegistry?: TerminalRegistry
  remoteBotStore?: ReturnType<typeof createRemoteBotStore>
  reconcileRemoteBots?: RemoteBotReconcile
  remoteBotConnectionStatus?: RemoteBotConnectionStatus
  remoteBotProjectExists?: RemoteBotProjectExists
  detailTokenKey?: Buffer
  shareStore?: ShareStore
  requestLedger?: RequestLedger
  /** Gate on this machine's Claude Code CLI before starting a turn; absent in tests that do not exercise it. */
  claudeCli?: ClaudeCliReadiness
  /** Trusted-client pairing and challenge routes; absent in tests that do not exercise client trust. */
  clientAuthenticator?: ClientAuthenticator
  /** Direct connections: pairing over the direct listener (see direct-listener). */
  direct?: { pairing: DirectPairing; certificateFingerprint: () => string; machine: () => DirectPairResponse['machine'] }
  /** Asks the cloud for the account's preferences now (they otherwise arrive with the next heartbeat). */
  refreshAccountPreferences?: () => Promise<void>
  webRoot?: string
}

type CreateAppInput =
  | (CreateAppOptions & { claudeCodeApi: ClaudeCodeApi; transcriptIndex: Pick<TranscriptIndexStore, 'getSession'> })
  | (CreateAppOptions & {
      claudeCodeApi?: undefined
      transcriptIndex: Pick<TranscriptIndexStore, 'getSession' | 'getProject' | 'listProjectsPage' | 'listProjectSessionsPage'>
    })

export function createApp(input: CreateAppInput): Hono {
  const app = new Hono()
  const indexChangeNotifier = input.indexChangeNotifier ?? (input.claudeCodeApi || input.liveTurnManager ? undefined : new IndexChangeNotifier())
  const rawTranscriptCache = input.rawTranscriptCache
  const claudeCodeApi =
    input.claudeCodeApi ??
    createClaudeCodeApi({
      transcriptIndex: input.transcriptIndex,
      ...(input.transcriptSyncer ? { mutationTarget: createSessionMutationTarget({ transcriptIndex: input.transcriptIndex, syncTranscript: input.transcriptSyncer }) } : {}),
    })
  const liveTurnManager =
    input.liveTurnManager ??
    new LiveTurnManager(
      indexChangeNotifier?.observeSession ? { signalSessionActivity: indexChangeNotifier.observeSession.bind(indexChangeNotifier) } : undefined,
      undefined,
      input.sessionContextUsageStore,
      input.settingsStore,
    )
  const sessionSearchStore = input.sessionSearchStore
  const sessionSearchReady = input.sessionSearchReady
  const modelCatalogProvider = input.modelCatalogProvider ?? defaultModelCatalogProvider
  const sessionWatcherRegistry = input.sessionWatcherRegistry ?? new SessionWatcherRegistry()
  const projectFilesWatcherRegistry = input.projectFilesWatcherRegistry ?? new ProjectFilesWatcherRegistry()
  const settingsStore = input.settingsStore
  const auth = input.auth ?? (process.env.NODE_ENV === 'test' ? noopAuth() : createAuth({ settingsStore }))
  app.use('*', requestId())
  // First, before the web app and the cookie login: the direct listener serves only trusted clients.
  app.use('*', directGuard(input.clientAuthenticator ?? { authenticate: () => null }))
  // Serve the bundled web app before auth: static assets and the SPA shell must load for an
  // unauthenticated visitor (otherwise the login page itself 401s). Only /api is a backend prefix;
  // /share and /detail are client-side SPA routes (backend lives under /api/share, /api/detail), so
  // they must fall back to the shell. Every other GET serves a file or the SPA index.
  if (input.webRoot) {
    const webRoot = input.webRoot
    const serveAsset = serveStatic({ root: webRoot })
    const serveIndex = serveStatic({ root: webRoot, path: 'index.html' })
    app.use('*', async (c, next) => {
      const path = c.req.path
      if (c.req.method !== 'GET' || path === '/api' || path.startsWith('/api/')) return next()
      // Serve a matching file; on miss (serveStatic calls the no-op next) return undefined. A missing
      // asset must 404, not get the HTML shell (a stale JS/CSS chunk served as text/html breaks the
      // browser); only navigation routes fall back to the SPA index.
      const hit = await serveAsset(c, async () => {})
      if (hit) return hit
      if (path.startsWith('/assets/')) return c.notFound()
      return serveIndex(c, next)
    })
  }
  app.use('*', auth.middleware)
  app.onError((error, c) => {
    const requestId = c.get('requestId') as string
    console.error(
      JSON.stringify({
        event: 'http_request_error',
        requestId,
        method: c.req.method,
        path: c.req.path,
        error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'UnknownError', message: String(error) },
      }),
    )
    return c.json({ error: 'internal_server_error', requestId }, 500)
  })
  registerHealthRoute(app, input.claudeCli ?? claudeCliReadiness)
  auth.registerRoutes(app)
  input.clientAuthenticator?.registerRoutes(app)
  if (input.direct) registerDirectPairRoute(app, { ...input.direct, isDirect: isDirectRequest })
  registerMachineUpdateRoutes(app)
  // After a client saves account preferences; answers with the settings now in effect.
  if (input.refreshAccountPreferences) {
    const refresh = input.refreshAccountPreferences
    app.post('/api/machine/account-preferences/refresh', async (c) => {
      await refresh()
      return c.json(settingsResponseSchema.parse({ settings: readSettings(settingsStore) }))
    })
  }
  registerShareAdminRoutes(app, input.shareStore, auth, input.transcriptIndex)
  registerProjectFileRoutes(app, { claudeCodeApi, watcherRegistry: projectFilesWatcherRegistry })
  registerDirectoryRoutes(app)
  if (input.terminalRegistry) registerTerminalRoutes(app, { registry: input.terminalRegistry, trustedClient: auth.trustedClient })
  registerTokenUsageRoutes(app, input.tokenUsageStore, input.tokenUsageReady, input.tokenUsageRefresh)
  if (input.remoteBotStore) registerRemoteBotRoutes(app, input.remoteBotStore, input.reconcileRemoteBots, input.remoteBotConnectionStatus, input.remoteBotProjectExists)
  const projectRoutesInput = {
    claudeCodeApi,
    liveTurnManager,
    modelCatalogProvider,
    indexChangeNotifier,
    selectedSessionVersionReader: input.selectedSessionVersionReader,
    timelineVersionReader: input.timelineVersionReader,
    refreshTaskSnapshot: input.refreshTaskSnapshot,
    refreshSubagentIndex: input.refreshSubagentIndex,
    subagentStore: input.subagentStore,
    sessionWatcherRegistry,
    syncTranscriptIndex: input.syncTranscriptIndex,
    settingsStore,
    turnOptionsStore: input.turnOptionsStore,
    sessionContextUsageStore: input.sessionContextUsageStore,
    sessionPinStore: input.sessionPinStore,
    sessionMetadataReader: (sessionId: string) => input.claudeSessionRegistry?.cliSessionMetadata(sessionId) ?? null,
    timelineMetadataReader: input.timelineMetadataReader,
    transcriptSyncer: input.transcriptSyncer,
    rawTranscriptCache,
    transcriptIndex: input.transcriptIndex,
    sessionSearchStore,
    sessionSearchReady,
    detailTokenKey: input.detailTokenKey,
    shareStore: input.shareStore,
    requestLedger: input.requestLedger,
    claudeCli: input.claudeCli,
  }
  registerProjectRoutes(app, projectRoutesInput)
  registerShareRoutes(app, projectRoutesInput, auth)
  return app
}

/**
 * Locate the bundled web assets shipped alongside the compiled server. In a published package,
 * `web/` sits next to `dist/`, so from the running file's directory it is `../web`. Returns
 * undefined when absent (e.g. API-only dev runs), leaving the server to run without a web UI.
 */
function resolveWebRoot(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidate = join(here, '..', 'web')
  return existsSync(join(candidate, 'index.html')) ? candidate : undefined
}

export function shutdownServer(server: { close(callback: () => void): unknown }, closeResources: () => Promise<void>): void {
  let finished = false
  const finishShutdown = () => {
    if (finished) return
    finished = true
    clearTimeout(deadline)
    forceCloseOwnedClaudeProcesses()
    process.exit(0)
  }
  const deadline = setTimeout(finishShutdown, 1000).unref()
  const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()))
  void Promise.allSettled([serverClosed, closeResources()]).then(finishShutdown)
}

const DEFAULT_PORT = 3000
const SERVER_SETTINGS_SCOPE = 'server'

/**
 * Listens on `port`, or, when it is taken and `fallback` allows, on a free port the system picks. Resolves to the port
 * listened on; rejects with the listen error otherwise.
 */
export function listenServer(
  server: {
    listen(port: number, host: string): unknown
    once(event: 'listening' | 'error', listener: (error?: NodeJS.ErrnoException) => void): unknown
    off(event: 'listening' | 'error', listener: (error?: NodeJS.ErrnoException) => void): unknown
    address(): unknown
  },
  options: { host: string; port: number; fallback: boolean },
): Promise<number> {
  const attempt = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error?: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        const address = server.address()
        resolve(typeof address === 'object' && address && 'port' in address ? Number(address.port) : port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, options.host)
    })
  return attempt(options.port).catch((error: NodeJS.ErrnoException) => {
    if (error?.code !== 'EADDRINUSE' || !options.fallback) throw error
    return attempt(0)
  })
}

export async function runServer(opts: { reconfigureGithub: boolean }): Promise<boolean> {
  timestampServerLog()
  console.log(startLine(cottaVersion(), process.pid, runsAsService()))
  const host = process.env.HOST ?? '127.0.0.1'
  // An explicit PORT is kept (taken means failing); otherwise the port this server listened on last time, from 3000.
  const explicitPort = process.env.PORT ? Number(process.env.PORT) : null
  let port = explicitPort ?? DEFAULT_PORT
  // Take the single-instance lock before touching the database, so a second server never indexes or writes.
  // False means another server holds it; the caller reports that.
  if (!acquireServerLock()) return false
  // Write the pid now, not on listen, so `cotta stop` can still kill a server stuck in setup; readiness is probed over HTTP.
  writePidRecord({ pid: process.pid, host, port, startedAt: Date.now() })
  // The user's shell environment (PATH, proxies, Claude Code's variables), before anything spawns the CLI or its tools.
  const loaded = await loadEnvironmentAtStart()
  if (loaded.environment) console.log(`Environment from ${loaded.environment.shell}${loaded.fresh ? '' : ` (saved ${loaded.environment.detectedAt}; the shell could not be read now)`}.`)
  else console.log("Could not read your login shell's environment; Claude Code runs with the service's. Run `cotta env detect` to check.")
  const core = await createCottaCore({
    onSettingsReady: (settingsStore) => ensureGithubConfig(settingsStore, { force: opts.reconfigureGithub }),
  })
  // Hosting concerns stay here: authentication and the bundled web UI are not part of the core.
  const auth = createAuth({ settingsStore: core.settingsStore, clientAuthenticator: core.clientAuthenticator })
  const directCertificate = () => loadOrCreateDirectCertificate()
  const app = createApp({
    ...core.appInput,
    auth,
    webRoot: resolveWebRoot(),
    claudeCli: claudeCliReadiness,
    direct: {
      pairing: core.directPairing,
      certificateFingerprint: () => directCertificate().fingerprint,
      machine: () => ({ machineId: readMachineRecord()?.machineId ?? null, publicKey: core.machineIdentity.publicKey, fingerprint: core.machineIdentity.fingerprint, name: hostname() }),
    },
  })
  // Direct connections (`cotta connect`): a TLS listener on the interface the user connects to, reported in heartbeats.
  const terminalSockets = (server: Pick<import('node:http').Server, 'on'>) => attachTerminalWebSocket({ server, registry: core.terminalRegistry, trustedClient: auth.trustedClient })
  const directListener = new DirectListener({ app, settings: core.settingsStore, certificate: directCertificate, onChange: () => core.directAddressesChanged(), onServer: terminalSockets })
  core.setDirectAddresses(() => {
    const current = directListener.current()
    return current ? [current] : []
  })
  directListener.start()
  const rememberedPort = Number(core.settingsStore.getAll(SERVER_SETTINGS_SCOPE).port)
  if (explicitPort === null && Number.isInteger(rememberedPort) && rememberedPort > 0) port = rememberedPort

  const server = createAdaptorServer({ fetch: app.fetch })
  terminalSockets(server as import('node:http').Server)

  const shutdown = () => shutdownServer(server, () => directListener.close().then(() => core.close()))
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      console.log(stopLine(signal))
      shutdown()
    })

  try {
    const listened = await listenServer(server as unknown as Parameters<typeof listenServer>[0], { host, port, fallback: explicitPort === null })
    if (listened !== port) {
      // Another program has the port (3000 is a common one on development machines): keep the new port, so this
      // machine's address stays the same from now on. Clients find it with `cotta status`.
      console.log(`${serverUrl({ host, port })} is in use by another program; using port ${listened} from now on.`)
      core.settingsStore.setMany(SERVER_SETTINGS_SCOPE, { port: listened })
    }
    writePidRecord({ pid: process.pid, host, port: listened, startedAt: Date.now() })
    console.log(`Cotta server listening on ${serverUrl({ host, port: listened })}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
      console.error(`Cotta server failed to start: ${serverUrl({ host, port })} is already in use.`)
      console.error('Stop the process using that port, or start Cotta with a different PORT.')
      // Exit outright like shutdown(): a lingering handle would otherwise keep the single-instance lock held.
      void core.close().finally(() => process.exit(1))
      return true
    }
    throw error
  }
  return true
}
