import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { TerminalError, TerminalRegistry } from './terminal-registry.js'
import type { TerminalBackend, TerminalConnection, TerminalExit, TerminalLaunch } from './terminal-shim.js'
import { MemoryTerminalStore } from './terminal-store.js'

/** A terminal as its shim holds it: all its output (replayed to each new connection) and what was done to it. */
type FakeTerminal = {
  launch: TerminalLaunch | null
  output: string[]
  written: string[]
  resizes: Array<[number, number]>
  hungUp: boolean
  connections: FakeConnection[]
  emit(data: string): void
  exit(exit: TerminalExit): void
  lose(reason: string): void
}

type FakeConnection = TerminalConnection & {
  disconnected: boolean
  listeners: { output: Array<(data: Buffer) => void>; exit: Array<(exit: TerminalExit) => void>; lost: Array<(reason: string, gone: boolean) => void> }
}

/**
 * Behaves as cotta-shim does for the registry: a new connection gets the output so far, then live output; only the
 * newest connection gets anything. Socket files are real (empty) files, so a later registry finds them.
 */
function fakeBackend(directory: string) {
  const terminals = new Map<string, FakeTerminal>()
  let count = 0
  const current = (terminal: FakeTerminal) => terminal.connections.at(-1)
  const connect = (socketPath: string): FakeConnection => {
    const terminal = terminals.get(socketPath)
    const connection: FakeConnection = {
      disconnected: false,
      listeners: { output: [], exit: [], lost: [] },
      onOutput(listener) {
        connection.listeners.output.push(listener)
        for (const data of terminal?.output ?? []) listener(Buffer.from(data))
      },
      onExit: (listener) => connection.listeners.exit.push(listener),
      onLost(listener) {
        connection.listeners.lost.push(listener)
        if (!terminal) queueMicrotask(() => listener('nothing listens', true))
      },
      write: (data) => (current(terminal as FakeTerminal) === connection ? terminal?.written.push(data) : undefined),
      resize: (cols, rows) => terminal?.resizes.push([cols, rows]),
      hangUp: () => {
        if (terminal) terminal.hungUp = true
      },
      disconnect: () => {
        connection.disconnected = true
      },
    }
    terminal?.connections.push(connection)
    return connection
  }
  const backend: TerminalBackend = {
    start(launch) {
      // Named as the real ones are (`t-` and 8 characters), so a directory scan finds them.
      const socketPath = join(directory, `t-fake${String(count++).padStart(4, '0')}.sock`)
      writeFileSync(socketPath, '')
      const terminal: FakeTerminal = {
        launch,
        output: [],
        written: [],
        resizes: [],
        hungUp: false,
        connections: [],
        emit(data) {
          terminal.output.push(data)
          const live = current(terminal)
          if (live && !live.disconnected) for (const listener of live.listeners.output) listener(Buffer.from(data))
        },
        exit(exit) {
          const live = current(terminal)
          if (live && !live.disconnected) for (const listener of live.listeners.exit) listener(exit)
        },
        lose(reason) {
          const live = current(terminal)
          if (live && !live.disconnected) for (const listener of live.listeners.lost) listener(reason, false)
        },
      }
      terminals.set(socketPath, terminal)
      return { socketPath, connection: connect(socketPath) }
    },
    connect,
  }
  return {
    backend,
    terminals: () => [...terminals.values()],
    /** A shim the daemon did not start (or forgot): its socket, and its note when given. */
    plant(name: string, note?: object) {
      const socketPath = join(directory, name)
      writeFileSync(socketPath, '')
      if (note) writeFileSync(`${socketPath}.json`, JSON.stringify(note))
      terminals.set(socketPath, { launch: null, output: [], written: [], resizes: [], hungUp: false, connections: [], emit() {}, exit() {}, lose() {} })
      return socketPath
    },
  }
}

function socket() {
  const sent: Array<string | Buffer> = []
  const closed: Array<{ code?: number; reason?: string }> = []
  return {
    sent,
    closed,
    bufferedAmount: 0,
    send: (data: string | Buffer) => sent.push(data),
    close: (code?: number, reason?: string) => closed.push({ code, reason }),
  } as unknown as WebSocket & { sent: Array<string | Buffer>; closed: Array<{ code?: number; reason?: string }> }
}

const directories: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function registry(options: { home?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cotta-term-'))
  directories.push(directory)
  const home = options.home ?? directory
  const { backend, terminals: started, plant } = fakeBackend(directory)
  const store = new MemoryTerminalStore()
  const make = () => new TerminalRegistry({ backend, store, homeDirectory: () => home, shimExecutable: () => '/bin/cotta-shim', socketDirectory: directory })
  return { terminals: make(), make, started, store, home, directory, plant }
}

describe('terminals on a machine', () => {
  it("start the user's shell under cotta-shim, from a login's environment, not the daemon's", () => {
    const previous = { SHELL: process.env.SHELL, COTTA_TEST_DAEMON_ONLY: process.env.COTTA_TEST_DAEMON_ONLY }
    delete process.env.SHELL
    process.env.COTTA_TEST_DAEMON_ONLY = 'daemon'
    try {
      const { terminals, started } = registry()
      terminals.create({ cols: 120, rows: 40 })
      const launch = started()[0]?.launch
      expect(launch?.shim).toBe('/bin/cotta-shim')
      // Without SHELL (launchd, systemd), the account's login shell, not /bin/sh.
      expect(launch?.command).toBe(userInfo().shell || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'))
      expect(launch?.args).toEqual(['-l'])
      expect([launch?.cols, launch?.rows]).toEqual([120, 40])
      expect(launch?.env).toMatchObject({ HOME: expect.any(String), USER: expect.any(String), TERM: 'xterm-256color' })
      expect(launch?.env).not.toHaveProperty('COTTA_TEST_DAEMON_ONLY')
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('start a shell in the directory asked for, or home, each under its own id, and remember it', () => {
    const { terminals, started, home, store } = registry()
    const project = mkdtempSync(join(tmpdir(), 'cotta-project-'))
    directories.push(project)
    const first = terminals.create({ cwd: project })
    const second = terminals.create()
    expect(first.id).not.toBe(second.id)
    expect(started().map((terminal) => terminal.launch?.cwd)).toEqual([project, home])
    expect(terminals.list().map(({ id, cwd, attached }) => ({ id, cwd, attached }))).toEqual([
      { id: first.id, cwd: project, attached: false },
      { id: second.id, cwd: home, attached: false },
    ])
    expect(store.list().map(({ id }) => id)).toEqual([first.id, second.id])
  })

  it('refuse a directory that is relative, missing or a file, and start nothing without cotta-shim', () => {
    const { terminals, home } = registry()
    const file = join(home, 'notes.txt')
    writeFileSync(file, '')
    for (const cwd of ['relative/dir', join(home, 'missing'), file]) {
      expect(() => terminals.create({ cwd })).toThrow(TerminalError)
    }
    const withoutShim = new TerminalRegistry({ shimExecutable: () => null, homeDirectory: () => home })
    expect(() => withoutShim.create()).toThrow(expect.objectContaining({ code: 'terminal_unavailable' }))
    expect(terminals.list()).toEqual([])
  })

  it('replay recent output to a client that attaches, and let a new attachment take over', () => {
    const { terminals, started } = registry()
    const { id } = terminals.create()
    const terminal = started()[0] as FakeTerminal
    terminal.emit('before attach\n')
    const first = socket()
    const attachment = terminals.attach(id, first)
    expect(first.sent.map(String)).toEqual(['before attach\n'])
    attachment.write('ls\r')
    attachment.resize(100, 30)
    expect(terminal.written).toEqual(['ls\r'])
    expect(terminal.resizes).toEqual([[100, 30]])
    terminal.emit('after\n')
    expect(first.sent.map(String)).toEqual(['before attach\n', 'after\n'])

    const second = socket()
    terminals.attach(id, second)
    expect(first.closed).toEqual([{ code: 4000, reason: 'terminal opened elsewhere' }])
    // The first client's input no longer reaches the shell.
    attachment.write('stale')
    expect(terminal.written).toEqual(['ls\r'])
    expect(second.sent.map(String)).toEqual(['before attach\n', 'after\n'])
    // Each connection the daemon replaced was let go.
    expect(terminal.connections.slice(0, -1).every((connection) => connection.disconnected)).toBe(true)
  })

  it('keep a detached terminal running for as long as it takes', () => {
    vi.useFakeTimers()
    const { terminals, started } = registry()
    const { id } = terminals.create()
    terminals.attach(id, socket()).detach()
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000)
    expect(terminals.get(id)).toMatchObject({ id, attached: false })
    expect(started()[0]?.hungUp).toBe(false)
  })

  it('hang up on close, and forget the terminal', () => {
    const { terminals, started, store } = registry()
    const { id } = terminals.create()
    const client = socket()
    terminals.attach(id, client)
    expect(terminals.close(id)).toBe(true)
    expect(client.closed).toEqual([{ code: 1000, reason: 'terminal closed' }])
    expect(started()[0]?.hungUp).toBe(true)
    expect(store.list()).toEqual([])
    expect(terminals.close(id)).toBe(false)
  })

  it('tell the client when the shell exits, and forget it', () => {
    const { terminals, started, store } = registry()
    const { id } = terminals.create()
    const client = socket()
    terminals.attach(id, client)
    started()[0]?.exit({ code: 0 })
    expect(client.sent).toContain(JSON.stringify({ type: 'exit', exitCode: 0, signal: null }))
    expect(client.closed).toEqual([{ code: 1000, reason: 'terminal exited' }])
    expect(terminals.get(id)).toBeNull()
    expect(store.list()).toEqual([])
    expect(() => terminals.attach(id, socket())).toThrow('This terminal has ended.')
  })

  it('forget a terminal whose shim is gone without an exit', () => {
    const { terminals, started } = registry()
    const { id } = terminals.create()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    started()[0]?.lose('the connection closed')
    expect(terminals.get(id)).toBeNull()
    error.mockRestore()
  })

  it('let terminals run on when the daemon stops, for the next daemon to take over', () => {
    const { terminals, make, started } = registry()
    const kept = terminals.create()
    const client = socket()
    terminals.attach(kept.id, client)
    started()[0]?.emit('still here\n')
    terminals.detachAll()
    expect(client.closed).toEqual([{ code: 1001, reason: 'server shutting down' }])
    expect(started()[0]?.hungUp).toBe(false)

    const next = make()
    expect(next.recover()).toBe(1)
    expect(next.list().map(({ id }) => id)).toEqual([kept.id])
    const again = socket()
    next.attach(kept.id, again)
    expect(again.sent.map(String)).toEqual(['still here\n'])
  })

  it('forget, when taking over, a terminal whose shim has gone', () => {
    const { terminals, make, store } = registry()
    const gone = terminals.create()
    terminals.detachAll()
    const row = store.list()[0]
    if (row) rmSync(row.socketPath)
    expect(make().recover()).toBe(0)
    expect(store.list().map(({ id }) => id)).not.toContain(gone.id)
  })

  it('keep a note beside each socket, and drop it once the terminal is closed or ends', () => {
    const { terminals, store } = registry()
    const closed = terminals.create()
    const ended = terminals.create()
    const [closedPath, endedPath] = store.list().map((row) => row.socketPath) as [string, string]
    expect(JSON.parse(readFileSync(`${closedPath}.json`, 'utf8'))).toEqual({ id: closed.id, cwd: closed.cwd, createdAtMs: closed.createdAtMs })
    terminals.close(closed.id)
    expect(existsSync(`${closedPath}.json`)).toBe(false)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    terminals.attach(ended.id, socket())
    expect(existsSync(`${endedPath}.json`)).toBe(true)
  })

  it('take over terminal shims the database lost, from their notes or else under home', () => {
    const { make, plant, store, home } = registry()
    plant('t-noted000.sock', { id: 'kept-id', cwd: '/work/project', createdAtMs: 1234 })
    plant('t-bare0000.sock')
    // A Claude Code shim's socket is not a terminal.
    plant('abcdefgh.sock')
    const next = make()
    expect(next.recover()).toBe(2)
    const listed = next.list()
    expect(listed.find((terminal) => terminal.id === 'kept-id')).toMatchObject({ cwd: '/work/project', createdAtMs: 1234 })
    expect(listed.find((terminal) => terminal.id !== 'kept-id')).toMatchObject({ cwd: home })
    // Remembered again, so the next daemon finds them the usual way.
    expect(store.list()).toHaveLength(2)
    const again = make()
    expect(again.recover()).toBe(2)
    expect(
      again
        .list()
        .map((terminal) => terminal.id)
        .sort(),
    ).toEqual(listed.map((terminal) => terminal.id).sort())
  })

  it('remove the socket of a shim that was killed, so it is not taken over again at every start', async () => {
    const { make, directory } = registry()
    const stale = join(directory, 't-killed00.sock')
    writeFileSync(stale, '')
    writeFileSync(`${stale}.json`, JSON.stringify({ id: 'killed', cwd: '/', createdAtMs: 1 }))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const next = make()
    expect(next.recover()).toBe(1)
    await vi.waitFor(() => expect(next.get('killed')).toBeNull())
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(`${stale}.json`)).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('nothing listens'))
  })
})
