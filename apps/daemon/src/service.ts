import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { logFilePath } from './cotta-home.js'

/**
 * Runs the server as the user's own background service, so it starts at login (or boot, with lingering) and comes
 * back after a crash. macOS: a LaunchAgent in the user's `gui/<uid>` domain. Linux: a systemd user unit. Both run
 * as the installing user — authorization is scoped to that OS user — and never need root, except Linux lingering,
 * which the user enables themselves. A clean stop (`cotta stop`, exit 0) is not restarted.
 */

export const LAUNCH_AGENT_LABEL = 'io.github.imleon.cotta'
export const SYSTEMD_UNIT = 'cotta.service'

/** Environment the service passes the server: the detected PATH and any Cotta settings the install ran with. */
export const SERVICE_ENV_KEYS = ['HOST', 'PORT', 'COTTA_DB_PATH', 'COTTA_CLOUD_URL'] as const

export type ServiceSpec = {
  /** The command that starts the server in the foreground, e.g. `[~/.cotta/current/bin/cotta, start, -f]`. */
  command: string[]
  environment: Record<string, string>
  logPath: string
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function launchAgentPlist(spec: ServiceSpec): string {
  const strings = (values: string[]) => values.map((value) => `      <string>${xmlEscape(value)}</string>`).join('\n')
  const environment = Object.entries(spec.environment)
    .map(([key, value]) => `      <key>${xmlEscape(key)}</key>\n      <string>${xmlEscape(value)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${strings(spec.command)}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${environment}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>StandardOutPath</key>
    <string>${xmlEscape(spec.logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(spec.logPath)}</string>
  </dict>
</plist>
`
}

/** systemd quoting: each argument in double quotes, with `\`, `"`, `$` and `%` escaped. */
function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$').replace(/%/g, '%%')}"`
}

export function systemdUnit(spec: ServiceSpec): string {
  const environment = Object.entries(spec.environment)
    .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
    .join('\n')
  return `[Unit]
Description=Cotta daemon
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${spec.command.map(systemdQuote).join(' ')}
${environment}
Restart=on-failure
RestartSec=10
StandardOutput=append:${spec.logPath}
StandardError=append:${spec.logPath}

[Install]
WantedBy=default.target
`
}

export type ServiceRunner = (command: string, args: string[]) => { status: number | null; stdout: string; stderr: string }

const run: ServiceRunner = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return { status: result.error ? null : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? result.error?.message ?? '' }
}

type Io = { log: (line: string) => void; error: (line: string) => void }

export type ServicePlatform = {
  kind: 'launchd' | 'systemd' | 'none'
  /** Where the service definition lives. */
  file: string
}

export function servicePlatform(options: { platform?: NodeJS.Platform; home?: string; runner?: ServiceRunner } = {}): ServicePlatform {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  if (platform === 'darwin') return { kind: 'launchd', file: join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`) }
  const file = join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT)
  if (platform !== 'linux') return { kind: 'none', file }
  // A user manager answers `is-system-running` (any state); without one (containers, no login session) it fails to connect.
  const probe = (options.runner ?? run)('systemctl', ['--user', 'is-system-running'])
  const reachable = probe.status !== null && !/Failed to connect|not been booted|No medium/i.test(`${probe.stdout}${probe.stderr}`)
  return { kind: reachable ? 'systemd' : 'none', file }
}

function launchdDomain(): string {
  return `gui/${userInfo().uid}`
}

/** Writes the service definition and (re)starts it. */
export function installService(spec: ServiceSpec, io: Io, options: { platform?: ServicePlatform; runner?: ServiceRunner; user?: string } = {}): number {
  const runner = options.runner ?? run
  const platform = options.platform ?? servicePlatform({ runner })
  mkdirSync(dirname(spec.logPath), { recursive: true, mode: 0o700 })
  if (platform.kind === 'launchd') {
    mkdirSync(dirname(platform.file), { recursive: true })
    writeFileSync(platform.file, launchAgentPlist(spec), { mode: 0o644 })
    // Replace any loaded copy so the new definition takes effect.
    runner('launchctl', ['bootout', `${launchdDomain()}/${LAUNCH_AGENT_LABEL}`])
    const loaded = runner('launchctl', ['bootstrap', launchdDomain(), platform.file])
    if (loaded.status !== 0) {
      io.error(`launchctl bootstrap failed: ${loaded.stderr.trim() || `exit ${loaded.status}`}`)
      return 1
    }
    io.log(`Installed LaunchAgent ${platform.file}; Cotta starts at login and restarts if it crashes.`)
    return 0
  }
  if (platform.kind === 'systemd') {
    mkdirSync(dirname(platform.file), { recursive: true })
    writeFileSync(platform.file, systemdUnit(spec), { mode: 0o644 })
    for (const args of [
      ['--user', 'daemon-reload'],
      ['--user', 'enable', SYSTEMD_UNIT],
      ['--user', 'restart', SYSTEMD_UNIT],
    ]) {
      const result = runner('systemctl', args)
      if (result.status !== 0) {
        io.error(`systemctl ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.status}`}`)
        return 1
      }
    }
    io.log(`Installed systemd user service ${platform.file}; Cotta starts with your user session and restarts if it crashes.`)
    const user = options.user ?? userInfo().username
    const linger = runner('loginctl', ['show-user', user, '--property=Linger', '--value'])
    if (linger.stdout.trim() !== 'yes') {
      io.log('Without lingering, systemd stops user services when you log out (an SSH session ending counts).')
      io.log(`To keep Cotta running after logout and start it at boot, run once: sudo loginctl enable-linger ${user}`)
    }
    return 0
  }
  io.error('No service manager is available here (no launchd, and no systemd user session).')
  io.error('Run `cotta start` instead; it runs in the background but stops on reboot and is not restarted after a crash.')
  return 1
}

/** Stops the service and removes its definition; a missing service is not an error. */
export function uninstallService(io: Io, options: { platform?: ServicePlatform; runner?: ServiceRunner } = {}): number {
  const runner = options.runner ?? run
  const platform = options.platform ?? servicePlatform({ runner })
  if (platform.kind === 'launchd') runner('launchctl', ['bootout', `${launchdDomain()}/${LAUNCH_AGENT_LABEL}`])
  if (platform.kind === 'systemd') runner('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT])
  if (!existsSync(platform.file)) {
    io.log('No Cotta service is installed.')
    return 0
  }
  rmSync(platform.file, { force: true })
  if (platform.kind === 'systemd') runner('systemctl', ['--user', 'daemon-reload'])
  io.log(`Removed ${platform.file}.`)
  return 0
}

/**
 * Starts the server through its installed service, so launchd or systemd keeps managing it: restarts it after a crash,
 * and does not lose it when the shell that ran `cotta start` (a CI job, an SSH session) goes away. A LaunchAgent that is
 * installed but not loaded is loaded; a systemd unit that is not enabled counts as not installed. 'none' when there is no
 * service to start: the caller starts the server itself. The server must not be running: a service started next to one
 * fails on its lock.
 */
export function startService(io: Io, options: { platform?: ServicePlatform; runner?: ServiceRunner } = {}): 'none' | number {
  const runner = options.runner ?? run
  const platform = options.platform ?? servicePlatform({ runner })
  if (platform.kind === 'none' || !existsSync(platform.file)) return 'none'
  if (platform.kind === 'launchd') {
    const target = `${launchdDomain()}/${LAUNCH_AGENT_LABEL}`
    const loaded = runner('launchctl', ['print', target]).status === 0
    // Loading runs it (RunAtLoad); a loaded one that stopped cleanly is started again.
    const args = loaded ? ['kickstart', target] : ['bootstrap', launchdDomain(), platform.file]
    const result = runner('launchctl', args)
    if (result.status !== 0) {
      io.error(`launchctl ${args[0]} failed: ${result.stderr.trim() || `exit ${result.status}`}`)
      return 1
    }
    return 0
  }
  if (runner('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT]).stdout.trim() !== 'enabled') return 'none'
  const result = runner('systemctl', ['--user', 'start', SYSTEMD_UNIT])
  if (result.status !== 0) {
    io.error(`systemctl --user start ${SYSTEMD_UNIT} failed: ${result.stderr.trim() || `exit ${result.status}`}`)
    return 1
  }
  return 0
}

export function serviceStatus(io: Io, options: { platform?: ServicePlatform; runner?: ServiceRunner } = {}): number {
  const runner = options.runner ?? run
  const platform = options.platform ?? servicePlatform({ runner })
  if (!existsSync(platform.file)) {
    io.log(platform.kind === 'none' ? 'No service manager is available here; use `cotta start`.' : 'No Cotta service is installed. Run `cotta service install`.')
    return 3
  }
  if (platform.kind === 'launchd') {
    const loaded = runner('launchctl', ['print', `${launchdDomain()}/${LAUNCH_AGENT_LABEL}`])
    const state = loaded.stdout.match(/^\s*state = (.+)$/m)?.[1]
    io.log(`LaunchAgent ${platform.file}: ${loaded.status === 0 ? `loaded${state ? ` (${state})` : ''}` : 'not loaded'}`)
    return loaded.status === 0 ? 0 : 3
  }
  if (platform.kind === 'systemd') {
    const active = runner('systemctl', ['--user', 'is-active', SYSTEMD_UNIT]).stdout.trim()
    io.log(`systemd user service ${platform.file}: ${active || 'unknown'}`)
    return active === 'active' ? 0 : 3
  }
  io.log(`Service definition ${platform.file} exists, but no service manager is available here.`)
  return 3
}

/** The service's environment: the detected PATH (or this process's), plus the Cotta settings in effect now. */
export function serviceEnvironment(detectedPath: string | null, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Record<string, string> {
  const environment: Record<string, string> = { PATH: detectedPath ?? env.PATH ?? '/usr/bin:/bin' }
  for (const key of SERVICE_ENV_KEYS) {
    const value = env[key]
    // A service starts in `/`, so a relative database path is pinned to where it pointed at install time.
    if (value) environment[key] = key === 'COTTA_DB_PATH' ? resolve(cwd, value) : value
  }
  return environment
}

export function defaultLogPath(): string {
  return logFilePath()
}
