import type { ModelCatalogResponse } from '@cotta/shared'
import { loginSessionEnvironment } from '../environment.js'
import { claudeProcessEnv, resolveClaudeExecutable } from './executable.js'
import { type ClaudeChild, resolveShimExecutable, ShimChild } from './shim-child.js'
import { CliTransport } from './transport.js'
import type { Query, QueryOptions, SDKControlGetContextUsageResponse, SDKUserMessage } from './types.js'

// Per-action control request timeouts: interactive/read controls fail fast while cold startup has room for MCP/plugins.
const INITIALIZE_TIMEOUT_MS = 30_000
const INTERRUPT_TIMEOUT_MS = 10_000
const CONTROL_ACTION_TIMEOUT_MS = 15_000
const CONTEXT_USAGE_TIMEOUT_MS = 10_000

// Includes closing transports that are no longer in the session runtime map.
const ownedProcesses = new Map<number, CliTransport>()
export function isOwnedClaudeProcess(pid: number): boolean {
  return ownedProcesses.has(pid)
}

export function forceCloseOwnedClaudeProcesses(): void {
  for (const transport of ownedProcesses.values()) transport.forceClose()
}

export function claudeArguments(options: QueryOptions): string[] {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio']
  if (options.includePartialMessages) args.push('--include-partial-messages')
  if (options.sessionId && options.resume) throw new Error('A Claude Code runtime cannot use both sessionId and resume.')
  if (options.sessionId) args.push('--session-id', options.sessionId)
  if (options.resume) args.push('--resume', options.resume)
  if (options.model) args.push('--model', options.model)
  if (options.effort) args.push('--effort', options.effort)
  if (options.permissionMode) args.push('--permission-mode', options.permissionMode)
  if (options.allowDangerouslySkipPermissions) args.push('--allow-dangerously-skip-permissions')
  // No --bare, settings override, or system-prompt override: native discovery is authoritative.
  return args
}

/** Persistent print-mode CLI; result frames end turns, never the input stream. */
export function query({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: QueryOptions }): Query {
  const args = claudeArguments(options)
  // Claude Code reports its state, which a daemon reconnecting to it later relies on.
  // A fresh login's environment, as if the user had started Claude Code in a terminal; never the daemon's own. The
  // caller adds only what this session needs (a provider for the model catalog, the auto-compact level).
  const env = claudeProcessEnv({ ...loginSessionEnvironment(), ...options.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' })
  // Always under cotta-shim, which holds Claude Code's pipes so it outlives daemon restarts.
  const shim = resolveShimExecutable()
  if (!shim) throw new Error('cotta-shim was not found (bin/cotta-shim next to the daemon, or COTTA_SHIM_PATH).')
  const child: ClaudeChild = new ShimChild({ shim, command: resolveClaudeExecutable(), args, cwd: options.cwd, env })
  const redactValues = Object.entries(env)
    .filter(([key]) => /token|secret|password|api.?key/i.test(key))
    .map(([, value]) => value ?? '')
  return queryOverChild(child, prompt, { canUseTool: options.canUseTool, redactValues })
}

/**
 * Takes over Claude Code held by a shim that a previous daemon started. It is not initialized again (each process
 * is, once, when it starts); the model catalog is the one this machine cached. The shim replays every line not
 * yet acknowledged, then forwards live ones.
 */
export function attachQuery({
  prompt,
  options,
}: {
  prompt: AsyncIterable<SDKUserMessage>
  options: { socketPath: string; claudePid: number | null; modelCatalog: ModelCatalogResponse; canUseTool?: QueryOptions['canUseTool'] }
}): Query {
  const child = new ShimChild({ attach: options.socketPath })
  return queryOverChild(child, prompt, { canUseTool: options.canUseTool, redactValues: [], initialized: options.modelCatalog, expectedPid: options.claudePid })
}

function queryOverChild(
  child: ClaudeChild,
  prompt: AsyncIterable<SDKUserMessage>,
  options: { canUseTool?: QueryOptions['canUseTool']; redactValues: string[]; initialized?: ModelCatalogResponse; expectedPid?: number | null },
): Query {
  const transport = new CliTransport(child, { canUseTool: options.canUseTool, processGroup: process.platform !== 'win32', redactValues: options.redactValues })
  // Register as soon as the pid is known (at once, recorded by the daemon that started it, or when the shim reports
  // it); an error or close request does not prove the child exited.
  let ownedPid = child.pid ?? options.expectedPid ?? undefined
  if (ownedPid !== undefined) ownedProcesses.set(ownedPid, transport)
  child.once('spawn', () => {
    if (child.pid === undefined || child.pid === ownedPid) return
    if (ownedPid !== undefined) ownedProcesses.delete(ownedPid)
    ownedPid = child.pid
    ownedProcesses.set(ownedPid, transport)
  })
  const release = () => {
    if (ownedPid !== undefined && ownedProcesses.get(ownedPid) === transport) ownedProcesses.delete(ownedPid)
  }
  child.once('exit', release)
  // Also when it never started or could not be reached (no exit then): a recorded pid must not stay "ours" for good.
  void transport.closed.then(release)
  const initialized = options.initialized
    ? Promise.resolve(options.initialized)
    : transport.request({ subtype: 'initialize', hooks: {}, sdkMcpServers: [] }, { timeoutMs: INITIALIZE_TIMEOUT_MS }).then((result) => {
        if (!Array.isArray(result.models)) throw new Error('Claude Code CLI initialize did not return a model catalog.')
        return result as ModelCatalogResponse
      })
  let closed = false
  let closeRequested = false
  let wakeClosed: (() => void) | null = null
  const markClosed = () => {
    closed = true
    const wake = wakeClosed
    wakeClosed = null
    wake?.()
  }
  void transport.closed.then(markClosed)
  const input = prompt[Symbol.asyncIterator]()
  const nextInput = (): Promise<IteratorResult<SDKUserMessage>> => {
    if (closed) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        wakeClosed = null
        action()
      }
      wakeClosed = () => finish(() => resolve({ done: true, value: undefined }))
      input.next().then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      )
    })
  }
  let inputFailure: Error | null = null
  // Observe failures immediately even when the caller has not attached a business reader yet.
  void (async () => {
    try {
      await initialized
      for (;;) {
        const next = await nextInput()
        if (next.done || closed) break
        await transport.write(next.value)
      }
    } catch (error) {
      if (!closeRequested) inputFailure = error instanceof Error ? error : new Error(String(error))
      await transport.close()
    } finally {
      void input.return?.().catch(() => {})
    }
  })()
  return {
    get pid() {
      return child.pid
    },
    ...(child instanceof ShimChild
      ? {
          shimSocket: child.socketPath,
          shimOutdated: () => child.outdated(),
          detach: () => {
            if (ownedPid !== undefined && ownedProcesses.get(ownedPid) === transport) ownedProcesses.delete(ownedPid)
            child.detach()
          },
        }
      : {}),
    initializationResult: () => initialized,
    interrupt: async () => {
      await initialized
      await transport.request({ subtype: 'interrupt' }, { timeoutMs: INTERRUPT_TIMEOUT_MS })
    },
    setPermissionMode: async (mode) => {
      await initialized
      await transport.request({ subtype: 'set_permission_mode', mode }, { timeoutMs: CONTROL_ACTION_TIMEOUT_MS })
    },
    applyFlagSettings: async (settings) => {
      await initialized
      await transport.request({ subtype: 'apply_flag_settings', settings }, { timeoutMs: CONTROL_ACTION_TIMEOUT_MS })
    },
    getContextUsage: async (settings) => {
      await initialized
      return (await transport.request({ subtype: 'get_context_usage', ...settings }, { timeoutMs: CONTEXT_USAGE_TIMEOUT_MS })) as SDKControlGetContextUsageResponse
    },
    close: () => {
      closeRequested = true
      markClosed()
      return transport.close()
    },
    [Symbol.asyncIterator]: () => {
      const output = transport[Symbol.asyncIterator]()
      return {
        next: async () => {
          const result = await output.next()
          if (result.done && inputFailure) throw inputFailure
          return result
        },
      }
    },
  }
}
