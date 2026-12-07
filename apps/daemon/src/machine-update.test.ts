import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cloudUpdateHandler, createMachineUpdater, detachedSpawn, runsAsService, updateLogPath, updateRequestSchema, updateScript } from './machine-update.js'

function app(options: { installRoot?: string; service?: boolean; now?: () => number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cotta-update-'))
  const started: Array<{ script: string; logFile: string }> = []
  const updater = createMachineUpdater({
    home,
    installRoot: options.installRoot,
    service: options.service,
    now: options.now,
    spawn: (script, logFile) => started.push({ script, logFile }),
  })
  return { updater, home, started }
}

describe('updating a machine', () => {
  it('runs the release installer for the version asked, detached, logging beside the install', async () => {
    const { started, updater, home } = app({ installRoot: '/home/u/.cotta/current', service: true })
    expect(updater.start('0.2.0-alpha.7')).toEqual({ ok: true })
    expect(started).toHaveLength(1)
    expect(started[0]?.logFile).toBe(updateLogPath(home))
    expect(started[0]?.script).toContain('https://github.com/imleon/cotta/releases/download/v0.2.0-alpha.7/install.sh')
    expect(started[0]?.script).toContain('sh -s -- --version 0.2.0-alpha.7\n')
    expect(started[0]?.script).not.toContain('restart')
  })

  it('starts one update at a time; another request waits until it is over or long overdue', () => {
    let now = 0
    const { started, updater } = app({ installRoot: '/x', now: () => now })
    expect(updater.start('0.2.1')).toEqual({ ok: true })
    expect(updater.inProgress()).toBe(true)
    expect(updater.start('0.2.1')).toEqual({ ok: false, error: 'update_in_progress' })
    expect(started).toHaveLength(1)
    // An update that never restarted the daemon (it failed) does not block the next one for good.
    now += 5 * 60 * 1000
    expect(updater.inProgress()).toBe(false)
    expect(updater.start('0.2.1')).toEqual({ ok: true })
    expect(started).toHaveLength(2)
  })

  it('installs without the service and restarts itself when it was started in the background', () => {
    const script = updateScript('0.2.1', { service: false, cotta: "/home/o'brien/.cotta/current/bin/cotta" })
    expect(script).toContain('--version 0.2.1 --no-service')
    expect(script).toContain(`'/home/o'\\''brien/.cotta/current/bin/cotta' restart`)
  })

  it('takes only release versions, and refuses in a source checkout', () => {
    for (const version of ['latest', '0.2', '1.0.0; rm -rf ~', 'v0.2.0', '../0.2.0']) expect(updateRequestSchema.safeParse({ version }).success, version).toBe(false)
    expect(updateRequestSchema.safeParse({ version: '0.2.0-alpha.7' }).success).toBe(true)
    const checkout = app()
    const previous = process.env.COTTA_INSTALL_ROOT
    delete process.env.COTTA_INSTALL_ROOT
    try {
      expect(checkout.updater.start('0.2.0')).toEqual({ ok: false, error: 'not_an_installed_build' })
      expect(checkout.started).toHaveLength(0)
    } finally {
      if (previous !== undefined) process.env.COTTA_INSTALL_ROOT = previous
    }
  })

  it('carries out each update the account asks for once, and only to a newer release', () => {
    const { started, updater } = app({ installRoot: '/x' })
    const logged: string[] = []
    const handle = cloudUpdateHandler(updater, '0.2.0', (message) => void logged.push(message))
    handle({ version: '0.1.9', requestedAtMs: 1 })
    handle({ version: '0.2.0', requestedAtMs: 2 })
    handle({ version: 'latest', requestedAtMs: 3 })
    expect(started).toHaveLength(0)
    handle({ version: '0.2.1', requestedAtMs: 4 })
    // Each heartbeat reply repeats the request until the machine runs it: started once.
    handle({ version: '0.2.1', requestedAtMs: 4 })
    expect(started).toHaveLength(1)
    expect(started[0]?.script).toContain('--version 0.2.1')
    expect(logged).toEqual(['Updating to 0.2.1, as the account asked.'])
    expect(updater.installed()).toBe(true)
  })

  it("shows the last update's log", () => {
    const { updater, home } = app({ installRoot: '/x' })
    expect(updater.log()).toBeNull()
    writeFileSync(updateLogPath(home), 'Updating Cotta to 0.2.1\nCould not download\n')
    expect(updater.log()).toContain('Could not download')
  })

  it('knows whether it runs as the login service', () => {
    expect(runsAsService({ INVOCATION_ID: 'abc' })).toBe(true)
    expect(runsAsService({ XPC_SERVICE_NAME: 'io.github.imleon.cotta' })).toBe(true)
    expect(runsAsService({ XPC_SERVICE_NAME: '0' })).toBe(false)
    expect(runsAsService({})).toBe(false)
  })
  it('runs the script detached, its output in the log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cotta-update-run-'))
    const log = join(dir, 'update.log')
    detachedSpawn(`echo "it ran: $COTTA_UPDATE_SCRIPT_MARK"; touch ${JSON.stringify(join(dir, 'done'))}`, log)
    for (let waited = 0; waited < 5000 && !existsSync(join(dir, 'done')); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(readFileSync(log, 'utf8')).toContain('it ran:')
  })
})
