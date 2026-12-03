import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { type Pty, TerminalError, TerminalRegistry } from './terminal-registry.js'

type FakePty = Pty & { output(data: string): void; exit(code?: number): void; written: string[]; signals: string[] }

function fakePty(pid = 4242): FakePty {
  let onData: (data: string) => void = () => {}
  let onExit: (event: { exitCode: number }) => void = () => {}
  const written: string[] = []
  const signals: string[] = []
  return {
    pid,
    written,
    signals,
    write: (data) => written.push(data),
    resize: vi.fn(),
    kill: (signal) => signals.push(signal ?? 'SIGTERM'),
    onData: (listener) => {
      onData = listener
      return { dispose() {} }
    },
    onExit: (listener) => {
      onExit = listener
      return { dispose() {} }
    },
    output: (data) => onData(data),
    exit: (exitCode = 0) => onExit({ exitCode }),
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

function registry(options: { home?: string } = {}) {
  const created: Array<{ file: string; args: string[]; cwd: string; env: Record<string, string | undefined>; pty: FakePty }> = []
  const killedGroups: Array<{ pid: number; signal: string }> = []
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'cotta-term-'))
  const terminals = new TerminalRegistry(
    (file, args, ptyOptions) => {
      const pty = fakePty(1000 + created.length)
      created.push({ file, args, cwd: ptyOptions.cwd, env: ptyOptions.env as Record<string, string | undefined>, pty })
      return pty
    },
    () => home,
    (pid, signal) => killedGroups.push({ pid, signal }),
  )
  return { terminals, created, killedGroups, home }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('terminals on a machine', () => {
  it("start the user's shell from a login's environment, not the daemon's", () => {
    const previous = { SHELL: process.env.SHELL, COTTA_TEST_DAEMON_ONLY: process.env.COTTA_TEST_DAEMON_ONLY }
    delete process.env.SHELL
    process.env.COTTA_TEST_DAEMON_ONLY = 'daemon'
    try {
      const { terminals, created } = registry()
      terminals.create()
      // Without SHELL (launchd, systemd), the account's login shell, not /bin/sh.
      expect(created[0]?.file).toBe(userInfo().shell || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh'))
      expect(created[0]?.env).toMatchObject({ HOME: expect.any(String), USER: expect.any(String), TERM: 'xterm-256color' })
      expect(created[0]?.env).not.toHaveProperty('COTTA_TEST_DAEMON_ONLY')
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  it('start a login shell in the directory asked for, or home, each under its own id', () => {
    const { terminals, created, home } = registry()
    const project = mkdtempSync(join(tmpdir(), 'cotta-project-'))
    const first = terminals.create({ cwd: project })
    const second = terminals.create()
    expect(first.id).not.toBe(second.id)
    expect(created.map(({ cwd }) => cwd)).toEqual([project, home])
    expect(created[0]?.args).toEqual(['-l'])
    expect(terminals.list().map(({ id, cwd, attached }) => ({ id, cwd, attached }))).toEqual([
      { id: first.id, cwd: project, attached: false },
      { id: second.id, cwd: home, attached: false },
    ])
  })

  it('refuse a directory that is relative, missing or a file', () => {
    const { terminals, home } = registry()
    const file = join(home, 'notes.txt')
    writeFileSync(file, '')
    for (const cwd of ['relative/dir', join(home, 'missing'), file]) {
      expect(() => terminals.create({ cwd })).toThrow(TerminalError)
    }
    expect(terminals.list()).toEqual([])
  })

  it('replay recent output to a client that attaches, and let a new attachment take over', () => {
    const { terminals, created } = registry()
    const { id } = terminals.create()
    const pty = created[0]!.pty
    pty.output('before attach\n')
    const first = socket()
    const attachment = terminals.attach(id, first)
    expect(first.sent.map(String)).toEqual(['before attach\n'])
    attachment.write('ls\r')
    expect(pty.written).toEqual(['ls\r'])
    pty.output('after\n')
    expect(first.sent.map(String)).toEqual(['before attach\n', 'after\n'])

    const second = socket()
    terminals.attach(id, second)
    expect(first.closed).toEqual([{ code: 4000, reason: 'terminal opened elsewhere' }])
    // The first client's input no longer reaches the shell.
    attachment.write('stale')
    expect(pty.written).toEqual(['ls\r'])
    expect(second.sent.map(String)).toEqual(['before attach\nafter\n'])
  })

  it('keep a detached terminal for a while, then hang it up', () => {
    vi.useFakeTimers()
    const { terminals, created, killedGroups } = registry()
    const { id } = terminals.create()
    terminals.attach(id, socket()).detach()
    vi.advanceTimersByTime(29 * 60 * 1000)
    expect(terminals.get(id)).not.toBeNull()
    vi.advanceTimersByTime(60 * 1000)
    expect(terminals.get(id)).toBeNull()
    expect(created[0]?.pty.signals).toEqual(['SIGHUP'])
    vi.advanceTimersByTime(2000)
    expect(killedGroups).toEqual([{ pid: 1000, signal: 'SIGKILL' }])
  })

  it('hang up on close, sparing the group when the shell already left', () => {
    vi.useFakeTimers()
    const { terminals, created, killedGroups } = registry()
    const { id } = terminals.create()
    const client = socket()
    terminals.attach(id, client)
    expect(terminals.close(id)).toBe(true)
    expect(client.closed).toEqual([{ code: 1000, reason: 'terminal closed' }])
    expect(created[0]?.pty.signals).toEqual(['SIGHUP'])
    created[0]?.pty.exit(129)
    vi.advanceTimersByTime(2000)
    expect(killedGroups).toEqual([])
    expect(terminals.close(id)).toBe(false)
  })

  it('tell the client when the shell exits, and forget it', () => {
    const { terminals, created } = registry()
    const { id } = terminals.create()
    const client = socket()
    terminals.attach(id, client)
    created[0]?.pty.exit(0)
    expect(client.sent).toContain(JSON.stringify({ type: 'exit', exitCode: 0 }))
    expect(terminals.get(id)).toBeNull()
    expect(() => terminals.attach(id, socket())).toThrow('This terminal has ended.')
  })
})
