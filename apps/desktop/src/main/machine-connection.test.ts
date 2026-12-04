import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientAuthMessageText } from '@cotta/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clientIdForKey, developmentSecretBox, loadOrCreateClientIdentity, type SecretBox } from './client-identity.js'
import { type CliResult, type DaemonCli, MachineConnection, type MachineConnectionOptions } from './machine-connection.js'
import { createMachineProxy } from './machine-proxy.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-desktop-'))
  roots.push(root)
  return root
}

const machineKey = { publicKey: 'machine-public-key', fingerprint: 'SHA256:machine' }

/** A daemon with its CLI: status, pairing approved by `clients approve`, and challenge/session checked with the client key. */
function fakeDaemon(options: { machineId?: string | null; running?: boolean; publicKey?: string; listensAfterPolls?: number; version?: string } = {}) {
  const daemon = {
    running: options.running ?? true,
    startingPolls: -1,
    machineId: options.machineId === undefined ? 'm_1' : options.machineId,
    trusted: new Set<string>(),
    pending: new Map<string, string>(),
    nonces: new Set<string>(),
    tokens: new Set<string>(),
    publicKey: options.publicKey ?? machineKey.publicKey,
    version: options.version ?? '1.0.0',
    pid: 100,
    /** What `POST /api/machine/update` does: by default, installs the version and restarts after a few status polls. */
    update: null as null | ((version: string) => Response),
    updates: [] as string[],
  }
  const calls: string[][] = []
  const ok = (stdout = ''): CliResult => ({ code: 0, stdout, stderr: '' })
  const cli: DaemonCli = {
    available: () => true,
    run: async (args) => {
      calls.push(args)
      if (args[0] === 'status') {
        if (daemon.startingPolls >= 0 && daemon.startingPolls-- === 0) daemon.running = true
        return ok(
          JSON.stringify({
            version: daemon.version,
            running: daemon.running,
            pid: daemon.running ? daemon.pid : null,
            url: daemon.running ? 'http://127.0.0.1:3000' : null,
            machine: { publicKey: daemon.publicKey, fingerprint: machineKey.fingerprint, machineId: daemon.machineId, cloudUrl: null },
          }),
        )
      }
      if (args[0] === 'clients' && args[1] === 'approve') {
        const clientKey = daemon.pending.get(args[2] ?? '')
        if (!clientKey) return { code: 1, stdout: '', stderr: 'No pairing request' }
        daemon.trusted.add(clientKey)
        return ok('Approved')
      }
      if (args[0] === 'start' || args[0] === 'service') {
        if (options.listensAfterPolls) daemon.startingPolls = options.listensAfterPolls
        else daemon.running = true
        return ok()
      }
      return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` }
    },
    spawn: (args, onLine) => {
      calls.push(args)
      onLine('To register this machine, open:')
      onLine('  https://cloud.test/activate?code=ABCD-EFGH')
      return {
        done: Promise.resolve().then(() => {
          daemon.machineId = 'm_1'
          return 0
        }),
        cancel: () => {},
      }
    },
  }
  const keys = new Map<string, string>()
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    if (url.pathname === '/api/clients/pairings') {
      const clientId = clientIdForKey(body.publicKey)
      keys.set(clientId, body.publicKey)
      daemon.pending.set('PAIR-CODE', clientId)
      return json({ code: 'PAIR-CODE', clientId, machine: { publicKey: daemon.publicKey, fingerprint: machineKey.fingerprint } }, 201)
    }
    if (url.pathname === '/api/clients/challenge') {
      if (!daemon.trusted.has(body.clientId)) return json({ error: 'client_not_trusted' }, 403)
      daemon.nonces.add('nonce-1')
      return json({ nonce: 'nonce-1', machine: { publicKey: daemon.publicKey, fingerprint: machineKey.fingerprint } })
    }
    if (url.pathname === '/api/clients/session') {
      const publicKey = keys.get(body.clientId)
      const message = Buffer.from(clientAuthMessageText(machineKey.fingerprint, body.clientId, body.nonce))
      const key = publicKey ? { key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' as const } : null
      if (!key || !daemon.nonces.delete(body.nonce) || !verify(null, message, key, Buffer.from(body.signature, 'base64url'))) return json({ error: 'client_authentication_failed' }, 401)
      const token = `token-${daemon.tokens.size + 1}`
      daemon.tokens.add(token)
      return json({ token, expiresAtMs: Date.now() + 12 * 60 * 60 * 1000 })
    }
    const authorization = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '')
    if (!authorization || !daemon.tokens.has(authorization)) return json({ error: 'unauthorized' }, 401)
    if (url.pathname === '/api/machine/update' && init?.method === 'POST') {
      daemon.updates.push(body.version)
      if (daemon.update) return daemon.update(body.version)
      // The installer replaces the files first, then the daemon restarts (a new process, its sessions forgotten).
      daemon.version = body.version
      setTimeout(() => {
        daemon.pid++
        daemon.tokens.clear()
      }, 5)
      return json({ status: 'started', version: body.version }, 202)
    }
    return json({ path: url.pathname, search: url.search, method: init?.method, cookie: new Headers(init?.headers).get('cookie') })
  })
  return { daemon, cli, calls, fetch: fetchImpl as unknown as typeof fetch }
}

async function machineFor(fake: ReturnType<typeof fakeDaemon>, dir?: string, extra: Partial<MachineConnectionOptions> = {}) {
  const root = dir ?? (await tempDir())
  const identity = loadOrCreateClientIdentity(join(root, 'client-key.pem'), developmentSecretBox)
  const opened: string[] = []
  const machine = new MachineConnection({
    cli: fake.cli,
    label: 'This Mac',
    registerName: 'test-mac',
    identity: () => identity,
    knownMachineFile: join(root, 'machines', 'local.json'),
    startArgs: ['service', 'install'],
    openExternal: (url) => opened.push(url),
    fetch: fake.fetch,
    clientName: 'test-mac',
    pollIntervalMs: 1,
    ...extra,
  })
  return { machine, opened, root }
}

describe('local machine', () => {
  it('pairs on first connect by approving locally, then signs in', async () => {
    const fake = fakeDaemon()
    const { machine, root } = await machineFor(fake)
    const phases: string[] = []
    machine.subscribe((state) => phases.push(state.phase))
    await machine.refresh()
    expect(phases).toEqual(['pairing', 'ready'])
    expect(machine.current()).toEqual({ phase: 'ready', machine: { fingerprint: machineKey.fingerprint, machineId: 'm_1', daemonUrl: 'http://127.0.0.1:3000' } })
    expect(fake.calls).toContainEqual(['clients', 'approve', 'PAIR-CODE', '--yes'])
    expect(JSON.parse(await readFile(join(root, 'machines', 'local.json'), 'utf8'))).toEqual(machineKey)

    // Reconnecting (a new app session) signs in without pairing again.
    const again = await machineFor(fake, root)
    await again.machine.refresh()
    expect(again.machine.current().phase).toBe('ready')
    expect(fake.calls.filter((args) => args[1] === 'approve')).toHaveLength(1)
  })

  it('walks a stopped and unregistered daemon through start and registration', async () => {
    const fake = fakeDaemon({ running: false, machineId: null })
    const { machine, opened } = await machineFor(fake)
    await machine.refresh()
    expect(machine.current()).toEqual({ phase: 'not_running' })
    await machine.act('start')
    expect(fake.calls).toContainEqual(['service', 'install'])
    expect(machine.current()).toEqual({ phase: 'unregistered', fingerprint: machineKey.fingerprint })
    await machine.act('register')
    expect(fake.calls).toContainEqual(['register', '--name', 'test-mac'])
    expect(opened).toEqual(['https://cloud.test/activate?code=ABCD-EFGH'])
    expect(machine.current().phase).toBe('ready')
  })

  it('waits for a started daemon to listen before moving on', async () => {
    const fake = fakeDaemon({ running: false, listensAfterPolls: 3 })
    const { machine } = await machineFor(fake)
    await machine.refresh()
    await machine.act('start')
    expect(machine.current().phase).toBe('ready')
    expect(fake.calls.filter((args) => args[0] === 'service')).toHaveLength(1)
  })

  it('explains a daemon that did not start in time with what the machine says', async () => {
    const fake = fakeDaemon({ running: false, listensAfterPolls: 1_000_000 })
    const { machine } = await machineFor(fake, undefined, { startTimeoutMs: 20, diagnose: async () => 'cotta.service: failed\n--- log\nError: listen EADDRINUSE' })
    await machine.refresh()
    await machine.act('start')
    expect(machine.current()).toEqual({
      phase: 'error',
      message: 'The Cotta daemon on This Mac did not start within 0 seconds.',
      details: 'cotta.service: failed\n--- log\nError: listen EADDRINUSE',
    })
  })

  it('shows what register printed when it could not reach the cloud', async () => {
    const fake = fakeDaemon({ machineId: null })
    fake.cli.spawn = (_args, onLine) => {
      onLine('Could not reach https://cloud.test: fetch failed (ETIMEDOUT)')
      return { done: Promise.resolve(1), cancel: () => {} }
    }
    const { machine, opened } = await machineFor(fake)
    await machine.refresh()
    await machine.act('register')
    expect(opened).toEqual([])
    expect(machine.current()).toEqual({
      phase: 'error',
      message: 'Registering This Mac failed before it could reach your Cotta account.',
      details: 'Could not reach https://cloud.test: fetch failed (ETIMEDOUT)',
    })
  })

  it('refuses a daemon whose key differs from the one first seen locally', async () => {
    const fake = fakeDaemon()
    const { machine, root } = await machineFor(fake)
    await machine.refresh()
    fake.daemon.publicKey = 'another-key'
    const other = await machineFor(fake, root)
    await other.machine.refresh()
    expect(other.machine.current()).toMatchObject({ phase: 'error', message: expect.stringContaining('identity changed') })
  })

  it('reports a missing daemon, installable when one is bundled', async () => {
    const fake = fakeDaemon()
    fake.cli.available = () => false
    const { machine } = await machineFor(fake)
    await machine.refresh()
    expect(machine.current()).toEqual({ phase: 'not_installed', canInstall: false })
  })
})

describe('remote machine', () => {
  it('stops at an unknown host until it is trusted, then reaches the daemon through the tunnel', async () => {
    const fake = fakeDaemon()
    let trusted = false
    const tunnels: number[] = []
    const { machine } = await machineFor(fake, undefined, {
      label: 'devbox',
      preflight: async () => (trusted ? null : { phase: 'host_unknown', fingerprints: ['ED25519 SHA256:abc'] }),
      trustHost: () => {
        trusted = true
      },
      connect: async (status) => {
        tunnels.push(Number(new URL(status.url as string).port))
        return 'http://127.0.0.1:52001'
      },
    })
    await machine.refresh()
    expect(machine.current()).toEqual({ phase: 'host_unknown', fingerprints: ['ED25519 SHA256:abc'] })
    expect(fake.calls).toEqual([])
    await machine.act('trust_host')
    expect(machine.current()).toMatchObject({ phase: 'ready', machine: { daemonUrl: 'http://127.0.0.1:52001' } })
    expect(tunnels).toEqual([3000])
    // Sign-in went through the tunnel's URL.
    expect(fake.fetch).toHaveBeenCalledWith('http://127.0.0.1:52001/api/clients/session', expect.anything())
  })

  it('reconnects with backoff after the connection drops, then signs in again', async () => {
    const fake = fakeDaemon()
    let up = true
    const { machine } = await machineFor(fake, undefined, {
      label: 'devbox',
      reconnectDelaysMs: [5, 5],
      connect: async () => {
        if (!up) throw new Error('SSH to devbox failed: Operation timed out')
        return 'http://127.0.0.1:52001'
      },
    })
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    const phases: string[] = []
    machine.subscribe((state) => phases.push(state.phase))

    up = false
    fake.daemon.tokens.clear()
    machine.connectionLost('The SSH connection to devbox closed.')
    expect(machine.current()).toMatchObject({ phase: 'reconnecting', message: 'The SSH connection to devbox closed.' })
    await vi.waitFor(() => expect(machine.current()).toMatchObject({ phase: 'reconnecting', message: 'SSH to devbox failed: Operation timed out' }))
    up = true
    await vi.waitFor(() => expect(machine.current().phase).toBe('ready'))
    expect(phases.filter((phase) => phase === 'error')).toEqual([])
    // A failure later, outside reconnecting, is an error again rather than a silent retry loop.
    up = false
    await machine.act('retry')
    expect(machine.current()).toMatchObject({ phase: 'error', message: 'SSH to devbox failed: Operation timed out' })
  })
})

describe('connection probe', () => {
  it('notices a daemon that stopped answering (dead tunnel) and reconnects', async () => {
    const fake = fakeDaemon()
    let hung = false
    const lost = vi.fn()
    const probing = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/api/health')) {
        if (!hung) return Response.json({ ok: true })
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      }
      return fake.fetch(input, init)
    }) as unknown as typeof fetch
    const { machine } = await machineFor(fake, undefined, { label: 'devbox', fetch: probing, probe: { intervalMs: 5, timeoutMs: 20 }, onLost: lost, reconnectDelaysMs: [60_000] })
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(lost).not.toHaveBeenCalled()

    hung = true
    await vi.waitFor(() => expect(machine.current()).toMatchObject({ phase: 'reconnecting', message: 'devbox stopped answering.' }))
    expect(lost).toHaveBeenCalledTimes(1)
    machine.dispose()
  })
})

describe('machine proxy', () => {
  it('forwards with the session, drops page credentials, and signs in again when the daemon restarted', async () => {
    const fake = fakeDaemon()
    const { machine } = await machineFor(fake)
    await machine.refresh()
    const forward = createMachineProxy((id) => (id === 'local' ? machine : undefined), fake.fetch)

    const first = await forward(new Request('cotta://app/machines/local/api/projects?limit=2', { headers: { Cookie: 'cotta_session=x' } }))
    expect(await first?.json()).toEqual({ path: '/api/projects', search: '?limit=2', method: 'GET', cookie: null })

    fake.daemon.tokens.clear() // restart: every token is gone
    const after = await forward(new Request('cotta://app/machines/local/api/sessions/s/turns', { method: 'POST', body: '{"text":"hi"}', headers: { 'Content-Type': 'application/json' } }))
    expect(after?.status).toBe(200)
    expect(await after?.json()).toMatchObject({ path: '/api/sessions/s/turns', method: 'POST' })

    // The daemon cannot be reached at all (tunnel down): not retried, the machine reconnects.
    const lost = vi.fn()
    const unreachable = createMachineProxy(() => ({ sessionFor: () => machine.sessionFor(), connectionLost: lost }), (async () =>
      Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch)
    expect((await unreachable(new Request('cotta://app/machines/local/api/projects')))?.status).toBe(503)
    expect(lost).toHaveBeenCalledWith('The daemon could not be reached: fetch failed')

    expect(await forward(new Request('cotta://app/index.html'))).toBeNull()
    expect((await forward(new Request('cotta://app/machines/other/api/projects')))?.status).toBe(404)
  })
})

describe('client identity', () => {
  it('keeps the key sealed at rest and reloads the same identity', async () => {
    const root = await tempDir()
    const sealed: SecretBox = {
      isAvailable: async () => true,
      encrypt: async (plain) => Buffer.from(Buffer.from(plain).toString('base64')),
      decrypt: async (data) => Buffer.from(data.toString(), 'base64').toString(),
    }
    const file = join(root, 'client-key.bin')
    const first = await loadOrCreateClientIdentity(file, sealed)
    expect((await readFile(file, 'utf8')).includes('PRIVATE KEY')).toBe(false)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const again = await loadOrCreateClientIdentity(file, sealed)
    expect(again.publicKey).toBe(first.publicKey)
    expect(first.clientId).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(first.publicKey).not.toBe((publicKey.export({ format: 'jwk' }) as { x: string }).x)
  })

  it('refuses to create a key it cannot protect', async () => {
    const root = await tempDir()
    const unavailable: SecretBox = { isAvailable: async () => false, encrypt: async () => Buffer.alloc(0), decrypt: async () => '' }
    await expect(loadOrCreateClientIdentity(join(root, 'k'), unavailable)).rejects.toThrow('Secure storage is unavailable')
    const refusing: SecretBox = { ...developmentSecretBox, encrypt: async () => Promise.reject(new Error('keychain')) }
    await expect(loadOrCreateClientIdentity(join(root, 'k'), refusing)).rejects.toThrow('Keychain')
  })
})

describe('This Mac follows the app', () => {
  it('updates a daemon older than the app, waits for it to restart, then connects to the new one', async () => {
    const fake = fakeDaemon({ version: '0.2.0-alpha.19' })
    const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0-alpha.20' })
    const states: unknown[] = []
    machine.subscribe((state) => states.push(state.phase === 'updating' ? state : state.phase))
    await machine.refresh()
    expect(fake.daemon.updates).toEqual(['0.2.0-alpha.20'])
    expect(states).toEqual(['pairing', { phase: 'updating', from: '0.2.0-alpha.19', to: '0.2.0-alpha.20' }, 'ready'])
    // Connected to the restarted daemon, with a session it issued.
    expect(fake.daemon.pid).toBe(101)
    expect(fake.daemon.tokens.has((await machine.sessionFor())?.token as string)).toBe(true)
  })

  it('leaves a daemon as new as the app, or newer, alone', async () => {
    for (const version of ['0.2.0-alpha.20', '0.2.1']) {
      const fake = fakeDaemon({ version })
      const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0-alpha.20' })
      await machine.refresh()
      expect(machine.current().phase).toBe('ready')
      expect(fake.daemon.updates).toEqual([])
    }
  })

  it('never updates a machine that does not follow the app', async () => {
    const fake = fakeDaemon({ version: '0.1.0' })
    const { machine } = await machineFor(fake)
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    expect(fake.daemon.updates).toEqual([])
  })

  it('connects to the old daemon when it does not update (a source checkout, a failure), and does not ask again', async () => {
    const fake = fakeDaemon({ version: '0.1.0' })
    fake.daemon.update = () => Response.json({ error: 'not_an_installed_build' }, { status: 409 })
    const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0' })
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    machine.connectionLost('lost')
    await machine.act('retry')
    expect(machine.current().phase).toBe('ready')
    expect(fake.daemon.updates).toEqual(['0.2.0'])
  })

  it('gives up waiting for a daemon that never restarts on the new version, and connects to what runs', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = fakeDaemon({ version: '0.1.0' })
    fake.daemon.update = () => Response.json({ status: 'started' }, { status: 202 })
    const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0', updateTimeoutMs: 20 })
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    expect(fake.daemon.updates).toEqual(['0.2.0'])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('did not restart on 0.2.0'))
    error.mockRestore()
  })

  it('waits for an update another app already started', async () => {
    const fake = fakeDaemon({ version: '0.1.0' })
    fake.daemon.update = (version) => {
      fake.daemon.version = version
      fake.daemon.pid++
      return Response.json({ error: 'update_in_progress' }, { status: 409 })
    }
    const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0' })
    await machine.refresh()
    expect(machine.current().phase).toBe('ready')
    expect(fake.daemon.pid).toBe(101)
  })

  it('gives the page no session while the daemon is being replaced', async () => {
    const fake = fakeDaemon({ version: '0.1.0' })
    fake.daemon.update = () => Response.json({ status: 'started' }, { status: 202 })
    const { machine } = await machineFor(fake, undefined, { followVersion: '0.2.0', updateTimeoutMs: 200 })
    const refreshing = machine.refresh()
    await vi.waitFor(() => expect(machine.current().phase).toBe('updating'))
    expect(await machine.sessionFor()).toBeNull()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await refreshing
  })
})
