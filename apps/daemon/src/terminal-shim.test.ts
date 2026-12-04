import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { resolveShimExecutable } from './claude-cli/shim-child.js'
import { TerminalRegistry } from './terminal-registry.js'
import { MemoryTerminalStore } from './terminal-store.js'

const shim = resolveShimExecutable({})

/** A WebSocket as the registry uses it, collecting what it is sent. */
function socket() {
  const sent: Array<string | Buffer> = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    sent,
    closed,
    bufferedAmount: 0,
    send: (data: string | Buffer) => sent.push(data),
    close: (code?: number, reason?: string) => closed.push({ code, reason }),
    text: () =>
      sent
        .filter((item) => Buffer.isBuffer(item))
        .map(String)
        .join(''),
  } as unknown as WebSocket & { sent: Array<string | Buffer>; closed: Array<{ code?: number; reason?: string }>; text(): string }
}

// Real shims and shells: slower than the unit tests, especially while the whole suite runs.
describe.skipIf(!shim)('terminals held by cotta-shim', { timeout: 20_000 }, () => {
  let directory: string
  let registries: TerminalRegistry[]

  beforeEach(() => {
    // Short: unix socket paths are limited to ~104 bytes.
    directory = realpathSync(mkdtempSync(join(tmpdir().length < 40 ? tmpdir() : '/tmp', 'ct-')))
    registries = []
  })
  afterEach(() => {
    // Whatever a failed test left running is hung up.
    for (const registry of registries) for (const { id } of registry.list()) registry.close(id)
    rmSync(directory, { recursive: true, force: true })
  })

  const store = new MemoryTerminalStore()
  const registry = () => {
    const created = new TerminalRegistry({ store, shimExecutable: () => shim, shell: () => '/bin/sh', socketDirectory: join(directory, 's'), homeDirectory: () => directory })
    registries.push(created)
    return created
  }

  it('run a shell that outlives the daemon, and replay its output to the next one', async () => {
    const first = registry()
    const { id } = first.create({ cols: 100, rows: 30 })
    const client = socket()
    const attachment = first.attach(id, client)
    // Quoted so the terminal's echo of the typed line does not match: only the shell's output does.
    attachment.write('echo su""m-$((40+2)); stty size\n')
    await vi.waitFor(() => expect(client.text()).toContain('sum-42'))
    await vi.waitFor(() => expect(client.text()).toContain('30 100'))
    attachment.resize(120, 40)
    attachment.write('stty size\n')
    await vi.waitFor(() => expect(client.text()).toContain('40 120'))

    // The daemon stops: the terminal keeps running, and the next daemon takes it over.
    first.detachAll()
    const second = registry()
    expect(second.recover()).toBe(1)
    const again = socket()
    const resumed = second.attach(id, again)
    await vi.waitFor(() => expect(again.text()).toContain('sum-42'))
    resumed.write('exit 4\n')
    await vi.waitFor(() => expect(again.sent).toContain(JSON.stringify({ type: 'exit', exitCode: 4, signal: null })))
    expect(second.list()).toEqual([])
    expect(store.list()).toEqual([])
  })

  it('find a running terminal again when the database lost it', async () => {
    const first = registry()
    const { id, cwd } = first.create()
    const client = socket()
    first.attach(id, client).write('echo no""ted\n')
    await vi.waitFor(() => expect(client.text()).toContain('noted'))
    first.detachAll()
    // A daemon with an empty database: the shim's socket and note are all there is.
    const fresh = new TerminalRegistry({ store: new MemoryTerminalStore(), shimExecutable: () => shim, shell: () => '/bin/sh', socketDirectory: join(directory, 's'), homeDirectory: () => '/' })
    registries.push(fresh)
    expect(fresh.recover()).toBe(1)
    expect(fresh.get(id)).toMatchObject({ id, cwd })
    const again = socket()
    fresh.attach(id, again)
    await vi.waitFor(() => expect(again.text()).toContain('noted'))
  })

  it('hang up a terminal that is closed: its shim goes', async () => {
    const terminals = registry()
    const { id } = terminals.create()
    const client = socket()
    terminals.attach(id, client).write('echo rea""dy\n')
    await vi.waitFor(() => expect(client.text()).toContain('ready'))
    const socketPath = store.list().find((row) => row.id === id)?.socketPath as string
    expect(existsSync(socketPath)).toBe(true)
    expect(terminals.close(id)).toBe(true)
    // The shim removes its socket as it exits.
    await vi.waitFor(() => expect(existsSync(socketPath)).toBe(false), { timeout: 10_000 })
  })

  it('notice a shell that exits while nobody is attached', async () => {
    const terminals = registry()
    const { id } = terminals.create()
    const client = socket()
    const attachment = terminals.attach(id, client)
    attachment.write('sleep 0.3; exit 0\n')
    attachment.detach()
    await vi.waitFor(() => expect(terminals.get(id)).toBeNull(), { timeout: 10_000 })
  })
})
