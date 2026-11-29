import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { z } from 'zod'
import { databasePath } from './cotta-home.js'

/**
 * The user's own command environment, detected once and kept in `environment.json` beside the database (`~/.cotta/`). A daemon run by launchd
 * or systemd gets only a minimal PATH (`/usr/bin:/bin:…`), so `claude`, `node` and the tools Claude Code runs (git,
 * package managers) would not be found. Detection runs the user's login + interactive shell — the only mode that
 * reads both profile and rc files, where installers add `~/.local/bin` and friends — at install time or when the
 * user asks to recheck; the daemon never guesses at runtime.
 */
const environmentFileSchema = z.object({ version: z.literal(1), shell: z.string(), path: z.string(), detectedAt: z.string() })
export type DetectedEnvironment = z.infer<typeof environmentFileSchema>

const MARKER = '__COTTA_PATH__'
const DETECT_TIMEOUT_MS = 15_000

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

/** Runs `shell` as a login + interactive shell and reads its PATH; null when it fails or prints none. */
export function probeShellPath(shell: string, timeoutMs = DETECT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    // Markers isolate the value from whatever the rc files print (banners, prompts, warnings).
    const child = spawn(shell, ['-l', '-i', '-c', `printf '\\n${MARKER}%s${MARKER}\\n' "$PATH"`], { stdio: ['ignore', 'pipe', 'ignore'], detached: false })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (output.length > 1_000_000) child.kill('SIGKILL')
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', () => {
      clearTimeout(timer)
      const match = output.match(new RegExp(`${MARKER}(.*?)${MARKER}`))
      resolve(match?.[1]?.trim() || null)
    })
  })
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

/** Detects the user's PATH and saves it; null (and nothing saved) when the shell could not be read. */
export async function detectEnvironment(options: { shell?: string; file?: string; probe?: typeof probeShellPath; now?: () => Date } = {}): Promise<DetectedEnvironment | null> {
  const shell = options.shell ?? userShell()
  const path = await (options.probe ?? probeShellPath)(shell)
  if (!path) return null
  const environment: DetectedEnvironment = { version: 1, shell, path, detectedAt: (options.now?.() ?? new Date()).toISOString() }
  writeDetectedEnvironment(environment, options.file ?? environmentFilePath())
  return environment
}

/** Puts a detected PATH in front of this process's PATH, so the CLI and everything it spawns see the user's tools. */
export function applyDetectedEnvironment(environment: DetectedEnvironment | null, env: NodeJS.ProcessEnv = process.env): void {
  if (environment) env.PATH = mergePath(environment.path, env.PATH)
}

/** Detects again and applies it to this process; keeps the current environment when detection fails. */
export async function redetectEnvironment(): Promise<DetectedEnvironment | null> {
  const environment = await detectEnvironment().catch(() => null)
  applyDetectedEnvironment(environment)
  return environment
}
