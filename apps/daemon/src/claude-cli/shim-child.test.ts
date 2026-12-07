import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachQuery, isOwnedClaudeProcess } from './query.js'
import { removeStaleShimLogs, resolveShimExecutable, SHIM_PROTOCOL, SHIM_PROTOCOL_MIN, ShimChild, shimBuild } from './shim-child.js'
import { CliTransport } from './transport.js'

const shim = resolveShimExecutable({})

describe('shim protocol', () => {
  it('speaks the protocol the shim in this checkout speaks, and the previous one at most', () => {
    // A change to the wire protocol raises PROTOCOL in crates/cotta-shim/src/lib.rs and SHIM_PROTOCOL here together.
    const main = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../../crates/cotta-shim/src/lib.rs'), 'utf8')
    expect(Number(/^pub const PROTOCOL: u32 = (\d+);$/m.exec(main)?.[1])).toBe(SHIM_PROTOCOL)
    expect(SHIM_PROTOCOL - SHIM_PROTOCOL_MIN).toBeGreaterThanOrEqual(0)
    expect(SHIM_PROTOCOL - SHIM_PROTOCOL_MIN).toBeLessThanOrEqual(1)
  })
})

// A stand-in for Claude Code's stream-json mode: answers control requests, echoes user messages, exits on EOF.
const FAKE_CLAUDE = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
rl.on('line', (line) => {
  const frame = JSON.parse(line)
  if (frame.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [], cwd: process.cwd() } } })
  else if (frame.type === 'user') send({ type: 'assistant', echo: frame.message, big: 'x'.repeat(frame.size ?? 0) })
})
rl.on('close', () => process.exit(3))
process.on('SIGTERM', () => process.exit(143))
// Ready only once the SIGTERM handler is in place (the kill test waits for this line).
process.stderr.write('fake claude ready\\n')
`

// Each test starts real processes (the shim and Node), which can be slow while the whole suite runs in parallel.
describe.skipIf(!shim)('ShimChild', { timeout: 20_000 }, () => {
  let directory: string
  let script: string

  beforeEach(() => {
    // Short path: unix socket paths are limited to ~104 bytes.
    directory = realpathSync(mkdtempSync(join(tmpdir().length < 40 ? tmpdir() : '/tmp', 'sc-')))
    script = join(directory, 'fake-claude.cjs')
    writeFileSync(script, FAKE_CLAUDE)
  })
  const children: ShimChild[] = []
  afterEach(() => {
    // A failed test must not leave a shim waiting out its orphan timeout.
    for (const child of children.splice(0)) child.kill('SIGKILL')
    rmSync(directory, { recursive: true, force: true })
  })

  const start = () => {
    const child = new ShimChild({ shim: shim as string, command: process.execPath, args: [script], cwd: directory, env: process.env, socketDirectory: join(directory, 's') })
    children.push(child)
    return child
  }

  it('carries control requests, messages and the exit code through the shim', async () => {
    const child = start()
    const transport = new CliTransport(child, { processGroup: true })
    const init = await transport.request({ subtype: 'initialize' })
    expect(init.cwd).toBe(directory)
    expect(child.pid).toBeGreaterThan(1)

    const iterator = transport[Symbol.asyncIterator]()
    await transport.write({ type: 'user', message: 'hello', size: 200_000 })
    const message = (await iterator.next()).value as unknown as { echo: string; big: string }
    expect(message.echo).toBe('hello')
    expect(message.big).toHaveLength(200_000)

    const exited = new Promise<[number | null, string | null]>((resolve) => child.once('exit', (code, signal) => resolve([code, signal])))
    child.stdin.end()
    expect(await exited).toEqual([3, null])
    await transport.closed
  })

  it('passes stderr and stops the child on kill', async () => {
    const child = start()
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    const closed = new Promise<[number | null, string | null]>((resolve) => child.once('close', (code, signal) => resolve([code, signal])))
    child.stdout.resume()
    // Wait until the script has installed its SIGTERM handler.
    while (!stderr.includes('fake claude ready')) await new Promise((resolve) => setTimeout(resolve, 10))
    child.kill('SIGTERM')
    expect(await closed).toEqual([143, null])
    expect(stderr).toContain('fake claude ready')
  })

  it('reports a shim that cannot start the command', async () => {
    const child = new ShimChild({ shim: shim as string, command: join(directory, 'missing'), args: [], env: process.env, socketDirectory: join(directory, 's') })
    const outcome = await new Promise<string>((resolve) => {
      child.once('error', (error: Error) => resolve(`error: ${error.message}`))
      child.once('exit', (code, signal) => resolve(`exit: ${signal ?? code}`))
    })
    // The shim's own message (it could not start the command) is in the error.
    expect(outcome).toMatch(/^error: cotta-shim exited before it accepted a connection \(1\): cotta-shim: could not start/)
  })

  it('detaches without stopping Claude Code, and a new client gets the unacknowledged lines again', async () => {
    const first = start()
    const firstTransport = new CliTransport(first, { processGroup: true })
    await firstTransport.request({ subtype: 'initialize' })
    const firstMessages = firstTransport[Symbol.asyncIterator]()
    await firstTransport.write({ type: 'user', message: 'before restart' })
    expect((await firstMessages.next()).value).toMatchObject({ echo: 'before restart' })
    const pid = first.pid
    // The message was handed on but not acknowledged (no next() yet): it is replayed to the next client.
    first.detach()
    expect(() => process.kill(pid as number, 0)).not.toThrow()

    const second = new ShimChild({ attach: first.socketPath })
    children.push(second)
    const secondTransport = new CliTransport(second, { processGroup: true })
    const secondMessages = secondTransport[Symbol.asyncIterator]()
    expect((await secondMessages.next()).value).toMatchObject({ echo: 'before restart' })
    expect(second.pid).toBe(pid)
    await secondTransport.write({ type: 'user', message: 'after restart' })
    expect((await secondMessages.next()).value).toMatchObject({ echo: 'after restart' })
    const exited = new Promise((resolve) => second.once('exit', (code) => resolve(code)))
    second.stdin.end()
    expect(await exited).toBe(3)
  })

  it('knows the build of the shim it starts, and calls any other build outdated', async () => {
    const build = shimBuild(shim)
    expect(build).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{12}$/)
    const child = start()
    child.stdout.resume()
    child.stderr.resume()
    // Not before the shim has said what it is.
    expect(child.outdated('0.0.0+000000000000')).toBe(false)
    await new Promise((resolve) => child.once('spawn', resolve))
    expect(child.outdated(build)).toBe(false)
    expect(child.outdated('0.0.0+000000000000')).toBe(true)
    // The current build unknown: nothing is called outdated.
    expect(child.outdated(null)).toBe(false)
  })

  it.each([
    ["an older Cotta's runner", '{"runner":"cotta-runner","protocol":1,"pid":1}', 'not a cotta-shim this daemon knows'],
    ['a newer protocol', `{"shim":"cotta-shim","protocol":${SHIM_PROTOCOL + 1},"mode":"claude","pid":1}`, `speaks protocol ${SHIM_PROTOCOL + 1}`],
    ['an older protocol than it keeps', `{"shim":"cotta-shim","protocol":${SHIM_PROTOCOL_MIN - 1},"mode":"claude","pid":1}`, `speaks protocol ${SHIM_PROTOCOL_MIN - 1}`],
    ['a protocol 1 shim (its greeting names no mode)', '{"shim":"cotta-shim","protocol":1,"pid":1}', 'not a cotta-shim this daemon knows'],
  ])('leaves alone %s: it says so and sends it nothing', async (_name, hello, message) => {
    const socketPath = join(directory, 'other.sock')
    const received: Buffer[] = []
    const server = createServer((connection) => {
      connection.on('data', (chunk) => received.push(chunk))
      connection.write(`H ${hello}\n`)
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      const child = new ShimChild({ attach: socketPath })
      const error = await new Promise<Error>((resolve) => child.once('error', resolve))
      expect(error.message).toContain(message)
      expect(error.message).toMatch(/leaving it alone/i)
      await new Promise((resolve) => setTimeout(resolve, 50))
      // No resume, no input, no signal: it keeps whatever it holds.
      expect(Buffer.concat(received).toString()).toBe('')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('reports a shim that is gone when attaching', async () => {
    const child = new ShimChild({ attach: join(directory, 'gone.sock') })
    const error = await new Promise<Error>((resolve) => child.once('error', resolve))
    expect(error.message).toContain('Unable to reach cotta-shim')
  })

  it('clears away what a killed shim left (its socket, spool and log) when attaching finds nothing listening', async () => {
    const socketPath = join(directory, 'killed.sock')
    // A listener killed outright leaves its socket file, as a shim killed with SIGKILL or for memory does.
    const listener = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socketPath)})`], { stdio: 'ignore' })
    await vi.waitFor(() => expect(existsSync(socketPath)).toBe(true))
    listener.kill('SIGKILL')
    await new Promise((resolve) => listener.once('exit', resolve))
    writeFileSync(`${socketPath}.spool`, 'unacknowledged output')
    writeFileSync(`${socketPath}.log`, 'started')

    const child = new ShimChild({ attach: socketPath })
    const error = await new Promise<Error>((resolve) => child.once('error', resolve))
    expect(error.message).toContain('Unable to reach cotta-shim')
    expect(existsSync(socketPath)).toBe(false)
    expect(existsSync(`${socketPath}.spool`)).toBe(false)
    await vi.waitFor(() => expect(existsSync(`${socketPath}.log`)).toBe(false), { timeout: 3_000 })
  }, 20_000)

  it('ends when signalled before the shim has answered (the signal goes to the shim itself)', async () => {
    const child = start()
    child.stdout.resume()
    child.stderr.resume()
    // Claude Code exits (TERM from the shim), or the shim ends before starting it: either way it ends.
    const ended = new Promise<string>((resolve) => {
      child.once('close', (code, signal) => resolve(`close ${signal ?? code}`))
      child.once('error', (error: Error) => resolve(`error ${error.message}`))
    })
    expect(child.pid).toBeUndefined()
    child.kill('SIGKILL')
    expect(await ended).toMatch(/^(close (143|SIGTERM)|error cotta-shim exited before it accepted a connection)/)
    await vi.waitFor(() => expect(spawnSync('pgrep', ['-f', child.socketPath]).status).not.toBe(0))
  })

  it('stops the shim and Claude Code when force-closed before the shim has answered, even if the daemon then goes', async () => {
    const child = start()
    const transport = new CliTransport(child, { processGroup: true, closeGraceMs: 10_000 })
    expect(child.pid).toBeUndefined()
    transport.forceClose()
    // As the daemon exiting at its shutdown deadline: nothing more reaches the shim from here.
    child.detach()
    const running = () => spawnSync('pgrep', ['-f', child.socketPath]).status === 0
    await vi.waitFor(() => expect(running()).toBe(false), { timeout: 8_000 })
  })

  it('refuses a shim directory that is not private to this user', () => {
    const open = join(directory, 'open')
    mkdirSync(open, { mode: 0o755 })
    chmodSync(open, 0o755)
    expect(() => new ShimChild({ shim: shim as string, command: process.execPath, args: [script], env: process.env, socketDirectory: open })).toThrow('mode 0700')
  })

  it('releases a recorded Claude Code pid when the shim to take over is gone', async () => {
    const pid = 2_000_000_000
    const runtime = attachQuery({ prompt: (async function* () {})(), options: { socketPath: join(directory, 'gone.sock'), claudePid: pid, modelCatalog: { models: [] } } })
    expect(isOwnedClaudeProcess(pid)).toBe(true)
    await expect(
      (async () => {
        for await (const _message of runtime) {
        }
      })(),
    ).rejects.toThrow('Unable to reach cotta-shim')
    await vi.waitFor(() => expect(isOwnedClaudeProcess(pid)).toBe(false))
  })

  it('removes the logs of shims that are gone', () => {
    const shims = join(directory, 'stale')
    mkdirSync(shims)
    writeFileSync(join(shims, 'gone.sock.log'), '')
    writeFileSync(join(shims, 'gone.sock.err'), '')
    writeFileSync(join(shims, 'gone.sock.spool'), '')
    writeFileSync(join(shims, 'live.sock'), '')
    writeFileSync(join(shims, 'live.sock.log'), '')
    removeStaleShimLogs(shims)
    expect(readdirSync(shims).sort()).toEqual(['live.sock', 'live.sock.log'])
  })

  it('removes the shim log once done', async () => {
    const child = start()
    child.stdout.resume()
    child.stderr.resume()
    await new Promise((resolve) => child.once('spawn', resolve))
    child.stdin.end()
    await new Promise((resolve) => child.once('close', resolve))
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(readdirSync(join(directory, 's'))).toEqual([])
  })
})
