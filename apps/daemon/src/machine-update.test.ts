import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createMachineUpdater, detachedSpawn, registerMachineUpdateRoutes, runsAsService, updateLogPath, updateScript } from './machine-update.js'

function app(options: { installRoot?: string; service?: boolean; now?: () => number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cotta-update-'))
  const started: Array<{ script: string; logFile: string }> = []
  const server = new Hono()
  registerMachineUpdateRoutes(
    server,
    createMachineUpdater({ home, installRoot: options.installRoot, service: options.service, now: options.now, spawn: (script, logFile) => started.push({ script, logFile }) }),
  )
  const post = (body: unknown) => server.request('/api/machine/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return { server, home, started, post }
}

describe('updating a machine', () => {
  it('runs the release installer for the version asked, detached, logging beside the install', async () => {
    const { started, post, home } = app({ installRoot: '/home/u/.cotta/current', service: true })
    const response = await post({ version: '0.2.0-alpha.7' })
    expect(response.status).toBe(202)
    expect(started).toHaveLength(1)
    expect(started[0]?.logFile).toBe(updateLogPath(home))
    expect(started[0]?.script).toContain('https://github.com/imleon/cotta/releases/download/v0.2.0-alpha.7/install.sh')
    expect(started[0]?.script).toContain('sh -s -- --version 0.2.0-alpha.7\n')
    expect(started[0]?.script).not.toContain('restart')
  })

  it('starts one update at a time; another request waits until it is over or long overdue', async () => {
    let now = 0
    const { started, post } = app({ installRoot: '/x', now: () => now })
    expect((await post({ version: '0.2.1' })).status).toBe(202)
    const second = await post({ version: '0.2.1' })
    expect(second.status).toBe(409)
    expect(await second.json()).toEqual({ error: 'update_in_progress' })
    expect(started).toHaveLength(1)
    // An update that never restarted the daemon (it failed) does not block the next one for good.
    now += 5 * 60 * 1000
    expect((await post({ version: '0.2.1' })).status).toBe(202)
    expect(started).toHaveLength(2)
  })

  it('installs without the service and restarts itself when it was started in the background', () => {
    const script = updateScript('0.2.1', { service: false, cotta: "/home/o'brien/.cotta/current/bin/cotta" })
    expect(script).toContain('--version 0.2.1 --no-service')
    expect(script).toContain(`'/home/o'\\''brien/.cotta/current/bin/cotta' restart`)
  })

  it('takes only release versions, and refuses in a source checkout', async () => {
    const installed = app({ installRoot: '/x' })
    for (const version of ['latest', '0.2', '1.0.0; rm -rf ~', 'v0.2.0', '../0.2.0']) expect((await installed.post({ version })).status).toBe(400)
    expect(installed.started).toHaveLength(0)
    const checkout = app()
    const previous = process.env.COTTA_INSTALL_ROOT
    delete process.env.COTTA_INSTALL_ROOT
    try {
      expect((await checkout.post({ version: '0.2.0' })).status).toBe(409)
    } finally {
      if (previous !== undefined) process.env.COTTA_INSTALL_ROOT = previous
    }
  })

  it("shows the last update's log", async () => {
    const { server, home } = app({ installRoot: '/x' })
    expect(await (await server.request('/api/machine/update')).json()).toEqual({ log: null })
    writeFileSync(updateLogPath(home), 'Updating Cotta to 0.2.1\nCould not download\n')
    expect(((await (await server.request('/api/machine/update')).json()) as { log: string }).log).toContain('Could not download')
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
