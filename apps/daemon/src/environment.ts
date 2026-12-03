import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import { userInfo } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { z } from 'zod'
import { databasePath } from './cotta-home.js'

/**
 * The user's own command environment, read from their login + interactive shell — the only mode that reads both
 * profile and rc files — and applied to the daemon. A daemon run by launchd or systemd starts with an almost empty
 * environment: a minimal PATH (`/usr/bin:/bin:…`) and none of what the user set up for Claude Code in their shell
 * (proxies, ANTHROPIC_BASE_URL and keys, nvm or conda). It is read on every start, so a change to the rc files takes
 * effect on the next start, and kept in `environment.json` beside the database (`~/.cotta/`, 0600) as the fallback
 * when the shell cannot be read; Recheck in Settings reads it again.
 */
const environmentFileSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  shell: z.string(),
  path: z.string(),
  /** Version 2: every variable worth carrying over (see `carriedVariables`). Version 1 kept PATH only. */
  env: z.record(z.string(), z.string()).optional(),
  detectedAt: z.string(),
})
export type DetectedEnvironment = z.infer<typeof environmentFileSchema>

const DETECT_TIMEOUT_MS = 15_000
/** On start a slow shell must not hold the daemon up for long; the saved environment covers it. */
export const START_DETECT_TIMEOUT_MS = 10_000

/**
 * Variables the shell itself sets while running (or an interactive rc file sets for its terminal), not the user's
 * setup. Nothing else needs leaving out: the shell starts from `loginEnvironment`, so what it reports is what its
 * profile and rc files set, whatever session the detection ran from.
 */
const SHELL_VARIABLES = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', 'TERM', 'COLORTERM', 'COLUMNS', 'LINES', 'PS1', 'PS2', 'PS3', 'PS4', 'PROMPT', 'RPROMPT', 'HISTFILE'])
/** Set by the service for the daemon itself (address, data): the shell never overrides them. */
const DAEMON_VARIABLES = new Set(['PORT', 'HOST', 'NODE_ENV'])
const DAEMON_PREFIX = 'COTTA_'

/** Whether a variable from the user's shell is part of their setup, to carry into the daemon. */
export function carriedVariable(name: string): boolean {
  return !SHELL_VARIABLES.has(name) && !DAEMON_VARIABLES.has(name) && !name.startsWith(DAEMON_PREFIX)
}

function carriedVariables(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'PATH' && carriedVariable(name)))
}

/** Beside the database, like the lock and log, so a dev server on its own COTTA_DB_PATH keeps its own. */
export function environmentFilePath(): string {
  return join(dirname(databasePath()), 'environment.json')
}

/** The shell the user logs in with; launchd and systemd do not always pass `SHELL`. */
export function userShell(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHELL) return env.SHELL
  try {
    const shell = userInfo().shell
    if (shell) return shell
  } catch {}
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'
}

/** The PATH a login starts from before the profile adds to it, as sshd and login(1) give it. */
const LOGIN_PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'

/**
 * What a login hands the shell, as sshd does: who and where the user is, a system PATH and the locale; nothing of the
 * process running the detection (a terminal, an editor, a Claude Code session the install ran in).
 */
export function loginEnvironment(shell: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let user: { username: string; homedir: string } | null = null
  try {
    user = userInfo()
  } catch {}
  const name = env.USER || env.LOGNAME || user?.username || ''
  const base: Record<string, string> = { HOME: env.HOME || user?.homedir || '/', USER: name, LOGNAME: name, SHELL: shell, PATH: LOGIN_PATH }
  for (const [key, value] of Object.entries(env)) if (value && (key === 'LANG' || key.startsWith('LC_'))) base[key] = value
  return base
}

/**
 * Runs `shell` as a login + interactive shell, started from `base` (a fresh login's environment), and reads its whole
 * environment, printed as JSON by this process's own Node (exact for any value, multi-line included); null when it
 * fails or prints none.
 */
export function probeShellEnvironment(shell: string, timeoutMs = DETECT_TIMEOUT_MS, base: Record<string, string> = loginEnvironment(shell)): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    // Node prints the environment as base64 JSON between markers it assembles from two arguments, so the marker never
    // appears whole in the command line (some environments keep the command line in a variable) and cannot occur in
    // the payload (no `_` in base64), whatever rc files print around it.
    const nonce = randomBytes(9).toString('hex')
    const marker = `__COTTA_ENV_${nonce}__`
    const node = `'${process.execPath.replaceAll("'", `'\\''`)}'`
    const code = 'const m=process.argv[1]+process.argv[2]+"__";process.stdout.write("\\n"+m+Buffer.from(JSON.stringify(process.env)).toString("base64")+m+"\\n")'
    const script = `${node} -e '${code}' __COTTA_ENV_ ${nonce}`
    // Its own process group, so a timeout ends whatever the rc files started too.
    const child = spawn(shell, ['-l', '-i', '-c', script], { env: base, stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    let output = ''
    let settled = false
    const finish = (env: Record<string, string> | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(env)
    }
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      // A process the rc files started may still hold stdout open (and with it 'close'): stop waiting for it.
      child.stdout.destroy()
      finish(null)
    }
    const timer = setTimeout(kill, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (output.length > 4_000_000) return kill()
      // Done as soon as the whole payload is in: what the rc files left running may hold stdout open long after.
      const env = parseProbe(output, marker)
      if (env) finish(env)
    })
    child.on('error', () => finish(null))
    child.on('close', () => finish(parseProbe(output, marker)))
    // The shell exited without a payload: whatever still holds its stdout gets a moment, not the whole timeout.
    child.on('exit', () => setTimeout(() => finish(parseProbe(output, marker)), 1_000).unref())
  })
}

function parseProbe(output: string, marker: string): Record<string, string> | null {
  const match = output.match(new RegExp(`${marker}([A-Za-z0-9+/=]*)${marker}`))
  try {
    const parsed = match?.[1] ? (JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as Record<string, unknown>) : null
    const env = parsed ? Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : null
    return env?.PATH ? env : null
  } catch {
    return null
  }
}

/** The PATH of the user's login + interactive shell; null when it cannot be read. */
export async function probeShellPath(shell: string, timeoutMs = DETECT_TIMEOUT_MS): Promise<string | null> {
  return (await probeShellEnvironment(shell, timeoutMs))?.PATH?.trim() || null
}

/** The detected PATH first, then any entries of the current PATH it lacks; empty and duplicate entries dropped. */
export function mergePath(preferred: string, current: string | undefined): string {
  const seen = new Set<string>()
  const entries: string[] = []
  for (const entry of [...preferred.split(delimiter), ...(current ?? '').split(delimiter)]) {
    if (!entry || seen.has(entry)) continue
    seen.add(entry)
    entries.push(entry)
  }
  return entries.join(delimiter)
}

export function readDetectedEnvironment(file = environmentFilePath()): DetectedEnvironment | null {
  if (!existsSync(file)) return null
  try {
    return environmentFileSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

function writeDetectedEnvironment(environment: DetectedEnvironment, file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(environment, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, file)
}

/** Detects the user's environment and saves it; null (and nothing saved) when the shell could not be read. */
export async function detectEnvironment(
  options: { shell?: string; file?: string; probe?: typeof probeShellEnvironment; now?: () => Date; timeoutMs?: number } = {},
): Promise<DetectedEnvironment | null> {
  const shell = options.shell ?? userShell()
  const env = await (options.probe ?? probeShellEnvironment)(shell, options.timeoutMs ?? DETECT_TIMEOUT_MS)
  const path = env?.PATH?.trim()
  if (!env || !path) return null
  const environment: DetectedEnvironment = { version: 2, shell, path, env: carriedVariables(env), detectedAt: (options.now?.() ?? new Date()).toISOString() }
  writeDetectedEnvironment(environment, options.file ?? environmentFilePath())
  return environment
}

/** The environment last applied to this process (detected now or read back), for `loginSessionEnvironment`. */
let appliedEnvironment: DetectedEnvironment | null = null

/**
 * What a login session carries beyond what login(1) hands the shell: on Linux pam_systemd sets these for an SSH login,
 * and `systemd-run --user` (which moves cotta-runner out of the daemon's service) needs them to reach the user's bus.
 */
const SESSION_VARIABLES = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']

/**
 * The environment Claude Code (and cotta-runner) start with: what a fresh login gives the user, as if they opened a
 * terminal or came in over SSH. That is the login's own variables, the session's, and what their shell's profile and
 * rc files set (the detected environment, PATH included). Nothing of the daemon's process: not its service manager's
 * variables (INVOCATION_ID, XPC_SERVICE_NAME, …), nor its own (COTTA_*, PORT); so it is the same whether launchd,
 * systemd or `cotta start` runs the daemon. Without any detected environment, the daemon's PATH stands in for the
 * shell's.
 */
export function loginSessionEnvironment(environment: DetectedEnvironment | null = appliedEnvironment, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result = loginEnvironment(environment?.shell ?? userShell(env), env)
  for (const name of SESSION_VARIABLES) {
    const value = env[name]
    if (value) result[name] = value
  }
  for (const [name, value] of Object.entries(environment?.env ?? {})) if (carriedVariable(name)) result[name] = value
  result.PATH = environment ? mergePath(environment.path, result.PATH) : (env.PATH ?? result.PATH)
  return result
}

/**
 * Applies a detected environment to this process, so the CLI and everything it spawns see the user's setup: the
 * user's variables (their values win over the service's, except the daemon's own), and their PATH in front.
 */
export function applyDetectedEnvironment(environment: DetectedEnvironment | null, env: NodeJS.ProcessEnv = process.env): void {
  if (!environment) return
  if (env === process.env) appliedEnvironment = environment
  for (const [name, value] of Object.entries(environment.env ?? {})) if (carriedVariable(name)) env[name] = value
  env.PATH = mergePath(environment.path, env.PATH)
}

/**
 * Makes this process's own requests (fetch, https: the cloud) honour the proxy variables now in its environment
 * (HTTPS_PROXY, HTTP_PROXY, NO_PROXY, either case). Node ignores them unless told, and reads NODE_USE_ENV_PROXY only
 * at startup, before the user's environment is applied. False on a Node without it.
 */
export function useEnvironmentProxy(): boolean {
  const setGlobalProxyFromEnv = (http as unknown as { setGlobalProxyFromEnv?: () => void }).setGlobalProxyFromEnv
  if (!setGlobalProxyFromEnv) return false
  try {
    setGlobalProxyFromEnv()
    return true
  } catch (error) {
    // A malformed proxy variable must not stop the daemon; its requests go direct, as before.
    console.error(`Ignoring the proxy settings in your environment: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Detects again and applies it to this process; keeps the current environment when detection fails. */
export async function redetectEnvironment(): Promise<DetectedEnvironment | null> {
  const environment = await detectEnvironment().catch(() => null)
  applyDetectedEnvironment(environment)
  useEnvironmentProxy()
  return environment
}

/**
 * On start: reads the user's shell environment afresh (within `START_DETECT_TIMEOUT_MS`), or falls back to the one
 * saved last time, and applies it. Returns what was applied and where it came from.
 */
export async function loadEnvironmentAtStart(options: { detect?: typeof detectEnvironment; file?: string } = {}): Promise<{ environment: DetectedEnvironment | null; fresh: boolean }> {
  const fresh = await (options.detect ?? detectEnvironment)({ timeoutMs: START_DETECT_TIMEOUT_MS, ...(options.file ? { file: options.file } : {}) }).catch(() => null)
  const environment = fresh ?? readDetectedEnvironment(options.file)
  applyDetectedEnvironment(environment)
  useEnvironmentProxy()
  return { environment, fresh: Boolean(fresh) }
}
