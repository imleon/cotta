import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installService,
  LAUNCH_AGENT_LABEL,
  launchAgentPlist,
  type ServiceRunner,
  type ServiceSpec,
  serviceEnvironment,
  servicePlatform,
  startService,
  systemdUnit,
  uninstallService,
} from './service.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-service-'))
  roots.push(root)
  return root
}

const spec = (root: string): ServiceSpec => ({
  command: ['/home/u/.cotta/current/bin/cotta', 'start', '--foreground'],
  environment: { PATH: '/home/u/.local/bin:/usr/bin', COTTA_CLOUD_URL: 'https://cloud.example/a&b' },
  logPath: join(root, '.cotta', 'cotta.log'),
})

function io() {
  return { log: vi.fn<(line: string) => void>(), error: vi.fn<(line: string) => void>() }
}

function runner(results: Record<string, { status: number; stdout?: string }> = {}) {
  return vi.fn<ServiceRunner>((command, args) => {
    const result = results[`${command} ${args.join(' ')}`] ?? { status: 0 }
    return { status: result.status, stdout: result.stdout ?? '', stderr: '' }
  })
}

describe('service definitions', () => {
  it('writes a LaunchAgent that restarts after a crash but not after a clean stop', () => {
    const plist = launchAgentPlist(spec('/r'))
    expect(plist).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`)
    expect(plist).toContain('<string>/home/u/.cotta/current/bin/cotta</string>\n      <string>start</string>')
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/)
    expect(plist).toContain('<string>https://cloud.example/a&amp;b</string>')
  })

  it('writes a systemd user unit with quoted arguments and environment', () => {
    const unit = systemdUnit({ ...spec('/r'), environment: { PATH: '/a b:/c', X: 'cost $5 at 100%' } })
    expect(unit).toContain('ExecStart="/home/u/.cotta/current/bin/cotta" "start" "--foreground"')
    expect(unit).toContain('Environment="PATH=/a b:/c"')
    expect(unit).toContain('Environment="X=cost $$5 at 100%%"')
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('WantedBy=default.target')
  })

  it('passes the detected PATH and pins a relative database path', () => {
    expect(serviceEnvironment('/detected', { PATH: '/current', COTTA_DB_PATH: 'data/cotta.sqlite', PORT: '3999', SECRET: 'x' }, '/work')).toEqual({
      PATH: '/detected',
      COTTA_DB_PATH: '/work/data/cotta.sqlite',
      PORT: '3999',
    })
    expect(serviceEnvironment(null, { PATH: '/current' })).toEqual({ PATH: '/current' })
  })
})

describe('service install', () => {
  it('picks launchd on macOS, systemd when a user manager answers, and nothing otherwise', () => {
    expect(servicePlatform({ platform: 'darwin', home: '/h' })).toEqual({ kind: 'launchd', file: `/h/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist` })
    expect(servicePlatform({ platform: 'linux', home: '/h', runner: runner({ 'systemctl --user is-system-running': { status: 1, stdout: 'degraded' } }) }).kind).toBe('systemd')
    const noUserManager = vi.fn<ServiceRunner>(() => ({ status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' }))
    expect(servicePlatform({ platform: 'linux', home: '/h', runner: noUserManager }).kind).toBe('none')
  })

  it('installs and replaces a LaunchAgent, then removes it', async () => {
    const root = await home()
    const platform = servicePlatform({ platform: 'darwin', home: root })
    const run = runner()
    expect(installService(spec(root), io(), { platform, runner: run })).toBe(0)
    expect(readFileSync(platform.file, 'utf8')).toContain('<key>RunAtLoad</key>')
    expect(run.mock.calls.map(([command, args]) => `${command} ${args[0]}`)).toEqual(['launchctl bootout', 'launchctl bootstrap'])

    expect(uninstallService(io(), { platform, runner: run })).toBe(0)
    expect(existsSync(platform.file)).toBe(false)
  })

  it('enables the systemd unit and says how to keep it running after logout', async () => {
    const root = await home()
    const platform = { kind: 'systemd' as const, file: join(root, '.config/systemd/user/cotta.service') }
    const out = io()
    const run = runner({ 'loginctl show-user u --property=Linger --value': { status: 0, stdout: 'no\n' } })
    expect(installService(spec(root), out, { platform, runner: run, user: 'u' })).toBe(0)
    expect(run.mock.calls.map(([, args]) => args.join(' '))).toEqual(['--user daemon-reload', '--user enable cotta.service', '--user restart cotta.service', 'show-user u --property=Linger --value'])
    expect(out.log).toHaveBeenCalledWith('To keep Cotta running after logout and start it at boot, run once: sudo loginctl enable-linger u')
  })

  it('stops at a failed systemctl step, and falls back to `cotta start` without a service manager', async () => {
    const root = await home()
    const out = io()
    const failing = runner({ 'systemctl --user enable cotta.service': { status: 1 } })
    expect(installService(spec(root), out, { platform: { kind: 'systemd', file: join(root, 'unit') }, runner: failing, user: 'u' })).toBe(1)
    expect(failing.mock.calls.map(([, args]) => args.join(' '))).not.toContain('--user restart cotta.service')

    const none = io()
    expect(installService(spec(root), none, { platform: { kind: 'none', file: join(root, 'unit') }, runner: runner() })).toBe(1)
    expect(none.error).toHaveBeenCalledWith(expect.stringContaining('Run `cotta start` instead'))
  })
})

describe('service start', () => {
  it('starts a loaded LaunchAgent, loads one that is not, and leaves a missing one to the caller', async () => {
    const root = await home()
    const platform = servicePlatform({ platform: 'darwin', home: root })
    expect(startService(io(), { platform, runner: runner() })).toBe('none')

    installService(spec(root), io(), { platform, runner: runner() })
    const loaded = runner()
    expect(startService(io(), { platform, runner: loaded })).toBe(0)
    expect(loaded.mock.calls.map(([, args]) => args[0])).toEqual(['print', 'kickstart'])

    const unloaded = runner({ [`launchctl print gui/${process.getuid?.()}/${LAUNCH_AGENT_LABEL}`]: { status: 113 } })
    expect(startService(io(), { platform, runner: unloaded })).toBe(0)
    expect(unloaded.mock.calls.map(([, args]) => args[0])).toEqual(['print', 'bootstrap'])

    const out = io()
    const failing = runner({ [`launchctl kickstart gui/${process.getuid?.()}/${LAUNCH_AGENT_LABEL}`]: { status: 5 } })
    expect(startService(out, { platform, runner: failing })).toBe(1)
    expect(out.error).toHaveBeenCalledWith('launchctl kickstart failed: exit 5')
  })

  it('starts an enabled systemd unit; a disabled one is left to the caller', async () => {
    const root = await home()
    const platform = { kind: 'systemd' as const, file: join(root, 'cotta.service') }
    installService(spec(root), io(), { platform, runner: runner(), user: 'u' })
    const enabled = runner({ 'systemctl --user is-enabled cotta.service': { status: 0, stdout: 'enabled\n' } })
    expect(startService(io(), { platform, runner: enabled })).toBe(0)
    expect(enabled.mock.calls.at(-1)?.[1]).toEqual(['--user', 'start', 'cotta.service'])

    const disabled = runner({ 'systemctl --user is-enabled cotta.service': { status: 1, stdout: 'disabled\n' } })
    expect(startService(io(), { platform, runner: disabled })).toBe('none')
  })
})
