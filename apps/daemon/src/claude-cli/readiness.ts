import { execFile } from 'node:child_process'
import type { ClaudeCliStatus } from '@cotta/shared'
import { redetectEnvironment } from '../environment.js'
import { claudeProcessEnv, resolveClaudeExecutable } from './executable.js'

/**
 * Lowest Claude Code CLI version Cotta supports: below it, submits are refused with `claude_cli_unsupported`.
 * Raised with a daemon release when Cotta starts depending on newer CLI behavior. There is no upper bound: newer
 * versions run, and show as unverified until a release has been tested with them.
 */
export const MINIMUM_CLAUDE_CODE_VERSION = '2.0.0'
/** Newest version this daemon release was tested with. */
export const VERIFIED_CLAUDE_CODE_VERSION = '2.1.332'

export const CLAUDE_CODE_INSTALL_DOCS_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup'

type Probe = () => Promise<{ path: string; output: string } | null>

/** The CLI on this daemon's PATH and what `claude --version` printed; null when there is none. */
const defaultProbe: Probe = async () => {
  let path: string
  try {
    path = resolveClaudeExecutable()
  } catch {
    return null
  }
  return new Promise((resolve) => {
    execFile(path, ['--version'], { env: claudeProcessEnv(), timeout: 10_000, maxBuffer: 16_384 }, (error, stdout) => {
      resolve({ path, output: error ? '' : stdout.trim() })
    })
  })
}

export function parseClaudeCodeVersion(output: string): string | null {
  return output.match(/^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s+\(Claude Code\)$/)?.[1] ?? null
}

/** Compares the numeric `major.minor.patch` part; prerelease tags are ignored. */
export function compareVersions(left: string, right: string): number {
  const parts = (version: string) =>
    version
      .split(/[-+]/)[0]!
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0)
  const [a, b] = [parts(left), parts(right)]
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

export function classifyClaudeCli(probe: { path: string; output: string } | null): ClaudeCliStatus {
  const minimumVersion = MINIMUM_CLAUDE_CODE_VERSION
  if (!probe) return { state: 'not_found', minimumVersion, installDocsUrl: CLAUDE_CODE_INSTALL_DOCS_URL }
  const version = parseClaudeCodeVersion(probe.output)
  if (!version) return { state: 'unrecognized', path: probe.path, minimumVersion, installDocsUrl: CLAUDE_CODE_INSTALL_DOCS_URL }
  if (compareVersions(version, minimumVersion) < 0) return { state: 'unsupported', path: probe.path, version, minimumVersion, installDocsUrl: CLAUDE_CODE_INSTALL_DOCS_URL }
  return { state: 'ready', path: probe.path, version, minimumVersion, verified: compareVersions(version, VERIFIED_CLAUDE_CODE_VERSION) <= 0 }
}

export type ClaudeCliUnavailableCode = 'claude_cli_not_found' | 'claude_cli_unsupported' | 'claude_cli_unrecognized'

/** A submit refused because this machine's Claude Code CLI cannot run it; `message` says how to fix it. */
export class ClaudeCliUnavailableError extends Error {
  constructor(
    readonly code: ClaudeCliUnavailableCode,
    message: string,
  ) {
    super(message)
  }
}

function unavailableError(status: Exclude<ClaudeCliStatus, { state: 'ready' }>): ClaudeCliUnavailableError {
  if (status.state === 'not_found')
    return new ClaudeCliUnavailableError(
      'claude_cli_not_found',
      `Claude Code is not installed on this machine (or not on the daemon's PATH). Install it (${status.installDocsUrl}), sign in with \`claude\`, then recheck in Settings.`,
    )
  if (status.state === 'unsupported')
    return new ClaudeCliUnavailableError(
      'claude_cli_unsupported',
      `Claude Code ${status.version} is older than ${status.minimumVersion}, the oldest version Cotta supports. Update it (\`claude update\`), then recheck in Settings.`,
    )
  return new ClaudeCliUnavailableError('claude_cli_unrecognized', `${status.path} did not report a Claude Code version. Check that it is Claude Code, then recheck in Settings.`)
}

/**
 * Whether this machine can run turns. A ready result is kept until `recheck`; an unavailable one is probed again
 * on every call, so installing or updating the CLI takes effect without restarting the daemon.
 */
export class ClaudeCliReadiness {
  private ready: Promise<ClaudeCliStatus> | null = null

  constructor(
    private readonly probe: Probe = defaultProbe,
    /** Runs before a recheck probes, e.g. to detect the user's PATH again after installing the CLI somewhere new. */
    private readonly beforeRecheck: () => Promise<unknown> = async () => {},
  ) {}

  async status(): Promise<ClaudeCliStatus> {
    if (this.ready) return this.ready
    const pending = this.probe().then(classifyClaudeCli)
    const status = await pending
    if (status.state === 'ready') this.ready ??= pending
    return status
  }

  async recheck(): Promise<ClaudeCliStatus> {
    this.ready = null
    await this.beforeRecheck()
    return this.status()
  }

  /** Throws `ClaudeCliUnavailableError` unless the CLI is ready. */
  async require(): Promise<void> {
    const status = await this.status()
    if (status.state !== 'ready') throw unavailableError(status)
  }
}

export const claudeCliReadiness = new ClaudeCliReadiness(defaultProbe, redetectEnvironment)
