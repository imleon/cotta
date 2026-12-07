import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareVersions, RELEASE_VERSION_PATTERN } from '@cotta/shared/cloud-protocol'
import { z } from 'zod'
import { cottaHome } from './cotta-home.js'

/**
 * Updating this machine from a client (stage 4): an app of the account asks for a release version, and the daemon runs the
 * same install.sh a user would, detached, so it outlives the restart it ends with. It adds no power such an app
 * lacks (it can already run any command through Claude Code), and only installs official GitHub releases. The account can
 * ask too, from the cloud's web page: the request comes with a heartbeat reply (see cloudUpdateHandler).
 */

export { RELEASE_VERSION_PATTERN }
export const updateRequestSchema = z.strictObject({ version: z.string().regex(RELEASE_VERSION_PATTERN) })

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

/** How long a started update keeps others out: as long as the App waits for one (a failed one must not block forever). */
const UPDATE_IN_PROGRESS_MS = 5 * 60 * 1000

export type MachineUpdater = ReturnType<typeof createMachineUpdater>

/** Starts installed-daemon updates, one at a time, and reads the last one's log.  */
export function createMachineUpdater(options: { installRoot?: string; home?: string; spawn?: UpdateSpawner; service?: boolean; now?: () => number } = {}) {
  const home = options.home ?? cottaHome()
  const now = options.now ?? Date.now
  // An update ends with this daemon restarting, so one started here is in progress for as long as this process runs
  // (up to the limit): a second click or another App must not start a second installer over the first.
  let startedAtMs: number | null = null
  const inProgress = () => startedAtMs !== null && now() - startedAtMs < UPDATE_IN_PROGRESS_MS
  const installRoot = () => options.installRoot ?? process.env.COTTA_INSTALL_ROOT
  return {
    inProgress,
    /** Whether this is an installed build, which can update itself (a source checkout cannot). */
    installed: () => Boolean(installRoot()),
    /** Starts the update to `version`, or says why not (`not_an_installed_build`, `update_in_progress`). */
    start(version: string): { ok: true } | { ok: false; error: 'not_an_installed_build' | 'update_in_progress' } {
      if (!installRoot()) return { ok: false, error: 'not_an_installed_build' }
      if (inProgress()) return { ok: false, error: 'update_in_progress' }
      startedAtMs = now()
      mkdirSync(home, { recursive: true, mode: 0o700 })
      const script = updateScript(version, { service: options.service ?? runsAsService(), cotta: join(home, 'current', 'bin', 'cotta') })
      ;(options.spawn ?? detachedSpawn)(script, updateLogPath(home))
      return { ok: true }
    },
    /** The last 30 lines of the last update's log, if there was one. */
    log(): string | null {
      const file = updateLogPath(home)
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(-30).join('\n') : null
    },
  }
}

/**
 * Carries out the updates the account asks for in heartbeat replies. The cloud names only a version: this machine
 * installs it from the official releases, only when it is newer than `currentVersion`, and each request once (a reply
 * repeats it until the machine runs that version; one that failed is not retried until the account asks again).
 */
export function cloudUpdateHandler(updater: Pick<MachineUpdater, 'start'>, currentVersion: string, log: (message: string) => void = console.log) {
  const handled = new Set<number>()
  return (request: { version: string; requestedAtMs: number }): void => {
    if (handled.has(request.requestedAtMs)) return
    handled.add(request.requestedAtMs)
    if (!RELEASE_VERSION_PATTERN.test(request.version) || compareVersions(currentVersion, request.version) >= 0) return
    const started = updater.start(request.version)
    log(started.ok ? `Updating to ${request.version}, as the account asked.` : `Could not update to ${request.version} as the account asked (${started.error}).`)
  }
}
