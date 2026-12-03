import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { z } from 'zod'
import { cottaHome } from './cotta-home.js'

/**
 * Updating this machine from a client (stage 4): a trusted client asks for a release version, and the daemon runs the
 * same install.sh a user would, detached, so it outlives the restart it ends with. It adds no power a trusted client
 * lacks (it can already run any command through Claude Code), and only installs official GitHub releases.
 */

export const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/
const updateRequestSchema = z.strictObject({ version: z.string().regex(RELEASE_VERSION_PATTERN) })

export function updateLogPath(home = cottaHome()): string {
  return join(home, 'update.log')
}

/**
 * How this daemon runs, which decides how the new version gets started: as the login service (the installer
 * reinstalls and restarts it), or in the background from `cotta start` (installed without the service, then
 * restarted with `cotta restart`).
 */
export function runsAsService(env: NodeJS.ProcessEnv = process.env): boolean {
  // systemd sets INVOCATION_ID for a unit's processes; launchd names the job in XPC_SERVICE_NAME.
  return Boolean(env.INVOCATION_ID) || env.XPC_SERVICE_NAME === 'io.github.imleon.cotta'
}

/** The shell script that installs `version` (from GitHub Releases, with curl or wget) and starts it. */
export function updateScript(version: string, options: { service: boolean; cotta: string }): string {
  if (!RELEASE_VERSION_PATTERN.test(version)) throw new Error(`not a release version: ${version}`)
  const url = `https://github.com/imleon/cotta/releases/download/v${version}/install.sh`
  return [
    'set -e',
    `echo "Updating Cotta to ${version} ($(date))"`,
    `script=$(curl -fsSL ${url} 2>/dev/null || wget -qO- ${url}) || { echo "Could not download ${url} with curl or wget." >&2; exit 1; }`,
    `printf '%s\\n' "$script" | sh -s -- --version ${version}${options.service ? '' : ' --no-service'}`,
    // The service is restarted by the installer; a background daemon restarts itself on the new version.
    ...(options.service ? [] : [`'${options.cotta.replaceAll("'", `'\\''`)}' restart`]),
    'echo "Update finished."',
  ].join('\n')
}

export type UpdateSpawner = (script: string, logFile: string) => void

export const detachedSpawn: UpdateSpawner = (script, logFile) => {
  const out = openSync(logFile, 'w', 0o600)
  try {
    // Its own session and no pipes back to this process, so stopping the daemon does not stop the installer. Under
    // systemd, restarting the unit stops every process in its control group: the installer moves to a scope of its
    // own first, where systemd-run can make one.
    const outer = [
      'if [ -n "$INVOCATION_ID" ] && command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet true >/dev/null 2>&1; then',
      '  exec systemd-run --user --scope --quiet /bin/sh -c "$COTTA_UPDATE_SCRIPT"',
      'fi',
      'exec /bin/sh -c "$COTTA_UPDATE_SCRIPT"',
    ].join('\n')
    const child = spawn('/bin/sh', ['-c', outer], { detached: true, stdio: ['ignore', out, out], env: { ...process.env, COTTA_UPDATE_SCRIPT: script } })
    child.unref()
  } finally {
    closeSync(out)
  }
}

/**
 * `POST /api/machine/update { version }`: starts the update and answers at once (202); the daemon restarts on the new
 * version shortly after. `GET /api/machine/update` reads the last update's log, to show why one did not finish.
 * Only an installed daemon (install.sh or npm) updates; a source checkout answers 409.
 */
/** How long a started update keeps others out: as long as the App waits for one (a failed one must not block forever). */
const UPDATE_IN_PROGRESS_MS = 5 * 60 * 1000

export function registerMachineUpdateRoutes(app: Hono, options: { installRoot?: string; home?: string; spawn?: UpdateSpawner; service?: boolean; now?: () => number } = {}): void {
  const home = options.home ?? cottaHome()
  const now = options.now ?? Date.now
  // An update ends with this daemon restarting, so one started here is in progress for as long as this process runs
  // (up to the limit): a second click or another App must not start a second installer over the first.
  let startedAtMs: number | null = null
  app.post('/api/machine/update', async (c) => {
    const parsed = updateRequestSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'invalid_version' }, 400)
    const installRoot = options.installRoot ?? process.env.COTTA_INSTALL_ROOT
    if (!installRoot) return c.json({ error: 'not_an_installed_build' }, 409)
    if (startedAtMs !== null && now() - startedAtMs < UPDATE_IN_PROGRESS_MS) return c.json({ error: 'update_in_progress' }, 409)
    startedAtMs = now()
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const script = updateScript(parsed.data.version, { service: options.service ?? runsAsService(), cotta: join(home, 'current', 'bin', 'cotta') })
    ;(options.spawn ?? detachedSpawn)(script, updateLogPath(home))
    return c.json({ status: 'started', version: parsed.data.version }, 202)
  })
  app.get('/api/machine/update', (c) => {
    const file = updateLogPath(home)
    const log = existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(-30).join('\n') : null
    return c.json({ log })
  })
}
