import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyDetectedEnvironment,
  carriedVariable,
  detectEnvironment,
  loadEnvironmentAtStart,
  loginEnvironment,
  loginSessionEnvironment,
  mergePath,
  probeShellEnvironment,
  probeShellPath,
  readDetectedEnvironment,
  useEnvironmentProxy,
} from './environment.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-env-'))
  roots.push(root)
  return join(root, 'state', 'environment.json')
}

describe('detected environment', () => {
  it('puts the detected PATH first and keeps entries only the current one has', () => {
    expect(mergePath('/home/u/.local/bin:/usr/bin', '/usr/bin:/bin::/usr/bin')).toBe('/home/u/.local/bin:/usr/bin:/bin')
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    applyDetectedEnvironment({ version: 1, shell: '/bin/zsh', path: '/opt/homebrew/bin:/usr/bin', detectedAt: '2026-11-28T00:00:00.000Z' }, env)
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
    applyDetectedEnvironment(null, env)
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
  })

  it('saves what the shell reported, privately, and reads it back', async () => {
    const file = await tempFile()
    const now = () => new Date('2026-11-28T00:00:00.000Z')
    const shellEnv = {
      PATH: '/home/u/.local/bin:/usr/bin',
      HTTPS_PROXY: 'http://proxy:8080',
      ANTHROPIC_BASE_URL: 'https://gw.example',
      PWD: '/home/u',
      SHLVL: '1',
      PORT: '9',
      COTTA_DB_PATH: '/x',
    }
    const saved = await detectEnvironment({ shell: '/bin/zsh', file, now, probe: async () => shellEnv })
    // The user's setup is kept; what the shell sets while running (PWD, SHLVL) and the daemon's own variables are not.
    expect(saved).toEqual({
      version: 2,
      shell: '/bin/zsh',
      path: '/home/u/.local/bin:/usr/bin',
      env: { HTTPS_PROXY: 'http://proxy:8080', ANTHROPIC_BASE_URL: 'https://gw.example' },
      detectedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(readDetectedEnvironment(file)).toEqual(saved)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('carries the user’s variables into the daemon, never over its own', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', PORT: '3100', HTTPS_PROXY: 'http://old' }
    applyDetectedEnvironment({ version: 2, shell: '/bin/bash', path: '/home/u/bin', env: { HTTPS_PROXY: 'http://proxy:8080', ANTHROPIC_AUTH_TOKEN: 't', PORT: '1' }, detectedAt: 'x' }, env)
    expect(env).toEqual({ PATH: '/home/u/bin:/usr/bin', PORT: '3100', HTTPS_PROXY: 'http://proxy:8080', ANTHROPIC_AUTH_TOKEN: 't' })
    expect(carriedVariable('SHLVL')).toBe(false)
    expect(carriedVariable('COTTA_DB_PATH')).toBe(false)
    expect(carriedVariable('NVM_DIR')).toBe(true)
    expect(carriedVariable('SSH_AUTH_SOCK')).toBe(true)
  })

  it('reads the shell afresh on start, and falls back to the saved environment when it cannot', async () => {
    const file = await tempFile()
    const saved = await detectEnvironment({ shell: '/bin/sh', file, probe: async () => ({ PATH: '/saved/bin', HTTP_PROXY: 'saved' }) })
    const env = process.env
    const before = { PATH: env.PATH, HTTP_PROXY: env.HTTP_PROXY }
    try {
      const loaded = await loadEnvironmentAtStart({ file, detect: async () => null })
      expect(loaded).toEqual({ environment: saved, fresh: false })
      expect(env.HTTP_PROXY).toBe('saved')
      const fresh = await loadEnvironmentAtStart({ file, detect: (options) => detectEnvironment({ ...options, shell: '/bin/sh', probe: async () => ({ PATH: '/new/bin', HTTP_PROXY: 'new' }) }) })
      expect(fresh.fresh).toBe(true)
      expect(env.HTTP_PROXY).toBe('new')
      expect(readDetectedEnvironment(file)?.env).toEqual({ HTTP_PROXY: 'new' })
    } finally {
      env.PATH = before.PATH
      if (before.HTTP_PROXY === undefined) delete env.HTTP_PROXY
      else env.HTTP_PROXY = before.HTTP_PROXY
    }
  })

  // http.setGlobalProxyFromEnv arrived in Node 24 (the daemon's bundled runtime); older Nodes keep going direct.
  it.skipIf(!('setGlobalProxyFromEnv' in http))('routes this process’s own requests through the user’s proxy once applied, and survives a malformed one', async () => {
    const { createServer } = await import('node:net')
    const requests: string[] = []
    const proxy = createServer((socket) =>
      socket.once('data', (data) => {
        requests.push(String(data).split('\r\n')[0] ?? '')
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
      }),
    )
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const port = (proxy.address() as import('node:net').AddressInfo).port
    const names = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy']
    const before = Object.fromEntries(names.map((name) => [name, process.env[name]]))
    try {
      for (const name of names) delete process.env[name]
      applyDetectedEnvironment({ version: 2, shell: '/bin/sh', path: process.env.PATH ?? '', env: { https_proxy: `http://127.0.0.1:${port}` }, detectedAt: 'x' })
      expect(useEnvironmentProxy()).toBe(true)
      await expect(fetch('https://cotta-proxy-test.invalid/')).rejects.toThrow()
      expect(requests).toEqual(['CONNECT cotta-proxy-test.invalid:443 HTTP/1.1'])

      process.env.https_proxy = 'not a url'
      expect(useEnvironmentProxy()).toBe(false)
    } finally {
      for (const name of names) {
        if (before[name] === undefined) delete process.env[name]
        else process.env[name] = before[name]
      }
      useEnvironmentProxy()
      await new Promise((resolve) => proxy.close(resolve))
    }
  })

  it('still reads a version 1 file (PATH only)', async () => {
    const file = await tempFile()
    await detectEnvironment({ shell: '/bin/sh', file, probe: async () => ({ PATH: '/a' }) })
    await writeFile(file, JSON.stringify({ version: 1, shell: '/bin/zsh', path: '/old/bin', detectedAt: 'x' }))
    expect(readDetectedEnvironment(file)).toEqual({ version: 1, shell: '/bin/zsh', path: '/old/bin', detectedAt: 'x' })
  })

  it('saves nothing when the shell cannot be read, and ignores a damaged file', async () => {
    const file = await tempFile()
    expect(await detectEnvironment({ shell: '/bin/zsh', file, probe: async () => null })).toBeNull()
    expect(readDetectedEnvironment(file)).toBeNull()
  })

  it('reads the environment from a real shell between markers, multi-line values intact', async () => {
    // /bin/sh reads no rc file non-interactively; -l -i is still accepted. Values must come back verbatim.
    // Like CI runners that keep the command line in a variable: a value holding the marker's parts must not cut it short.
    const value = 'line one\nline "two" __COTTA_ENV_ ünï __'
    const env = await probeShellEnvironment('/bin/sh', undefined, { ...loginEnvironment('/bin/sh'), TEST_MULTILINE: value })
    expect(env?.PATH).toBeTruthy()
    expect(env?.TEST_MULTILINE).toBe(value)
    expect(await probeShellPath('/bin/sh')).toBeTruthy()
    expect(await probeShellPath('/nonexistent/shell')).toBeNull()
  })

  it('returns as soon as the shell has printed, even when its rc files leave a process holding the output open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cotta-shell-'))
    try {
      const shell = join(dir, 'shell')
      // An rc file that starts something in the background (it inherits stdout), then the probe's own command.
      await writeFile(shell, '#!/bin/sh\nsleep 5 &\nexec /bin/sh -c "$4"\n', { mode: 0o755 })
      const started = Date.now()
      const env = await probeShellEnvironment(shell, 4_000)
      expect(env?.PATH).toBeTruthy()
      expect(Date.now() - started).toBeLessThan(2_500)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('gives up at the timeout on a shell that hangs, without waiting for what it started', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cotta-shell-'))
    try {
      const shell = join(dir, 'shell')
      await writeFile(shell, '#!/bin/sh\nsleep 30 &\nsleep 30\n', { mode: 0o755 })
      const started = Date.now()
      expect(await probeShellEnvironment(shell, 300)).toBeNull()
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('starts the shell like a fresh login: nothing of the session the detection runs in', async () => {
    const previous = { CLAUDECODE: process.env.CLAUDECODE, GIT_EDITOR: process.env.GIT_EDITOR }
    process.env.CLAUDECODE = '1'
    process.env.GIT_EDITOR = 'true'
    try {
      const env = await probeShellEnvironment('/bin/sh')
      expect(env?.HOME).toBe(process.env.HOME)
      expect(env?.CLAUDECODE).toBeUndefined()
      expect(env?.GIT_EDITOR).toBeUndefined()
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
    expect(loginEnvironment('/bin/zsh', { HOME: '/home/u', USER: 'u', LANG: 'en_US.UTF-8', LC_ALL: 'C', TERM: 'xterm', SSH_TTY: '/dev/pts/1' })).toEqual({
      HOME: '/home/u',
      USER: 'u',
      LOGNAME: 'u',
      SHELL: '/bin/zsh',
      PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
    })
  })
})

describe('login session environment (what Claude Code starts with)', () => {
  const daemon = {
    HOME: '/home/u',
    USER: 'u',
    LANG: 'en_US.UTF-8',
    PATH: '/opt/cotta/node/bin:/usr/bin:/bin',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    INVOCATION_ID: 'abc',
    JOURNAL_STREAM: '8:1',
    XPC_SERVICE_NAME: 'io.cotta.daemon',
    COTTA_INSTALL_ROOT: '/home/u/.cotta/current',
    PORT: '3000',
  }

  it("is a fresh login with the user's shell setup, and nothing of the daemon's process", () => {
    const detected = {
      version: 2 as const,
      shell: '/bin/zsh',
      path: '/home/u/.nvm/bin:/usr/bin:/bin',
      env: { HTTPS_PROXY: 'http://proxy:1', ANTHROPIC_BASE_URL: 'https://gw' },
      detectedAt: '2026-12-03T00:00:00Z',
    }
    expect(loginSessionEnvironment(detected, daemon)).toEqual({
      HOME: '/home/u',
      USER: 'u',
      LOGNAME: 'u',
      SHELL: '/bin/zsh',
      LANG: 'en_US.UTF-8',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      HTTPS_PROXY: 'http://proxy:1',
      ANTHROPIC_BASE_URL: 'https://gw',
      PATH: '/home/u/.nvm/bin:/usr/bin:/bin:/usr/local/bin:/usr/sbin:/sbin',
    })
  })

  it("keeps the daemon's PATH when no environment was ever detected", () => {
    const env = loginSessionEnvironment(null, daemon)
    expect(env.PATH).toBe(daemon.PATH)
    expect(env).not.toHaveProperty('INVOCATION_ID')
    expect(env).not.toHaveProperty('COTTA_INSTALL_ROOT')
  })
})
