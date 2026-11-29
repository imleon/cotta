import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { manualInstallCommand, Ssh, shellQuote, sshFailure, validDestination } from './ssh.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

type Reply = { code: number; stdout?: string; stderr?: string }
type Handler = (command: string, args: string[], child: FakeChild) => Reply | 'stay' | Promise<Reply | 'stay'>

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  onKill: (() => void) | null = null
  kill(): boolean {
    this.killed = true
    this.onKill?.()
    this.finish({ code: 0 })
    return true
  }
  finish(reply: Reply): void {
    if (reply.stdout) this.stdout.write(reply.stdout)
    if (reply.stderr) this.stderr.write(reply.stderr)
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => {
      this.emit('exit', reply.code)
      this.emit('close', reply.code)
    })
  }
}

/** Runs `handler` for each process ssh.ts starts; 'stay' keeps the process running (a tunnel) until killed. */
function fakeSpawn(handler: Handler) {
  const calls: { command: string; args: string[]; child: FakeChild }[] = []
  const spawn = ((command: string, args: string[]) => {
    const child = new FakeChild()
    calls.push({ command, args, child })
    void Promise.resolve(handler(command, args, child)).then((reply) => {
      if (reply !== 'stay') child.finish(reply)
    })
    return child as unknown as ChildProcess
  }) as unknown as typeof import('node:child_process').spawn
  return { spawn, calls }
}

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-ssh-'))
  roots.push(root)
  return root
}

const option = (args: string[], name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)

describe('ssh helpers', () => {
  it('accepts destinations ssh reads, nothing that could be an option', () => {
    expect(validDestination('devbox')).toBe(true)
    expect(validDestination('leon@10.0.0.2')).toBe(true)
    expect(validDestination('ssh://leon@host:2222')).toBe(true)
    expect(validDestination('-oProxyCommand=evil')).toBe(false)
    expect(validDestination('host extra')).toBe(false)
    expect(validDestination('')).toBe(false)
  })

  it('quotes arguments for the remote shell', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`)
  })

  it('explains ssh failures', () => {
    expect(sshFailure('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@', 'h').kind).toBe('host_changed')
    expect(sshFailure('No ED25519 host key is known for h and you have requested strict checking.\nHost key verification failed.', 'h').kind).toBe('host_unknown')
    expect(sshFailure('leon@h: Permission denied (publickey).', 'h').kind).toBe('auth')
    expect(sshFailure('ssh: connect to host h port 22: Connection refused', 'h').message).toBe('SSH to h failed: ssh: connect to host h port 22: Connection refused')
  })
})

describe('Ssh', () => {
  it('shows an unknown host’s fingerprints, and trusts exactly the keys confirmed', async () => {
    const root = await tempDir()
    const knownHostsFile = join(root, 'Application Support', 'known_hosts')
    const hostKey = 'devbox ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKey\n'
    const { spawn, calls } = fakeSpawn(async (command, args) => {
      if (command === 'ssh-keygen') return { code: 0, stdout: '256 SHA256:abc123 devbox (ED25519)\n' }
      if (option(args, 'StrictHostKeyChecking') === 'accept-new') {
        await writeFile((option(args, 'UserKnownHostsFile') ?? '').replaceAll('"', ''), hostKey)
        return { code: 0 }
      }
      const trusted = await readFile(knownHostsFile, 'utf8').catch(() => '')
      return trusted.includes('HostKey') ? { code: 0 } : { code: 255, stderr: 'No ED25519 host key is known for devbox and you have requested strict checking.\nHost key verification failed.\n' }
    })
    const ssh = new Ssh({ destination: 'devbox', knownHostsFile, userKnownHostsFile: join(root, 'user_known_hosts'), spawn })

    const check = await ssh.checkHost()
    expect(check).toEqual({ status: 'unknown', fingerprints: ['ED25519 SHA256:abc123'], entries: hostKey })
    // Strict checks name both files, quoted (the app's lives under "Application Support").
    expect(option(calls[0]?.args ?? [], 'UserKnownHostsFile')).toBe(`"${join(root, 'user_known_hosts')}" "${knownHostsFile}"`)
    expect(calls[0]?.args).toContain('BatchMode=yes')

    if (check.status === 'unknown') ssh.trust(check.entries)
    expect(await readFile(knownHostsFile, 'utf8')).toBe(hostKey)
    expect(await ssh.checkHost()).toEqual({ status: 'trusted' })
  })

  it('refuses a changed host key and a login that needs a password', async () => {
    const root = await tempDir()
    const changed = fakeSpawn(() => ({ code: 255, stderr: '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n' }))
    const ssh = new Ssh({ destination: 'devbox', knownHostsFile: join(root, 'kh'), spawn: changed.spawn })
    expect(await ssh.checkHost()).toMatchObject({ status: 'failed', message: expect.stringContaining('host key of devbox changed') })
    expect(changed.calls).toHaveLength(1)

    const password = fakeSpawn(() => ({ code: 255, stderr: 'leon@devbox: Permission denied (publickey,password).\n' }))
    const other = new Ssh({ destination: 'devbox', knownHostsFile: join(root, 'kh'), spawn: password.spawn })
    expect(await other.checkHost()).toMatchObject({ status: 'failed', message: expect.stringContaining('needs a key') })
  })

  it('runs the installed cotta on the host, and tells SSH failures from command failures', async () => {
    const root = await tempDir()
    let reachable = true
    const { spawn, calls } = fakeSpawn((_command, args) => {
      if (!reachable) return { code: 255, stderr: 'ssh: connect to host devbox port 22: Operation timed out\n' }
      const command = args.at(-1) ?? ''
      if (command.startsWith('test -x')) return { code: 1 }
      return { code: 0, stdout: '{"running":true}\n' }
    })
    const cli = new Ssh({ destination: 'devbox', knownHostsFile: join(root, 'kh'), spawn }).cli()
    expect(await cli.available()).toBe(false)
    expect(calls[0]?.args.at(-1)).toBe('test -x "$HOME/.cotta/current/bin/cotta"')
    expect(await cli.run(['clients', 'approve', 'AB-CD', '--yes'])).toMatchObject({ code: 0 })
    expect(calls[1]?.args.slice(-3)).toEqual(['-T', 'devbox', `exec "$HOME/.cotta/current/bin/cotta" 'clients' 'approve' 'AB-CD' '--yes'`])

    reachable = false
    await expect(cli.available()).rejects.toThrow('SSH to devbox failed: ssh: connect to host devbox port 22: Operation timed out')
    expect(await cli.run(['status', '--json'])).toMatchObject({ code: 255, stderr: expect.stringContaining('Operation timed out') })
  })

  it('installs the given release with its install.sh, checking for curl or wget and tar', async () => {
    const root = await tempDir()
    const { spawn, calls } = fakeSpawn(() => ({ code: 0 }))
    const ssh = new Ssh({ destination: 'devbox', knownHostsFile: join(root, 'kh'), spawn })
    await ssh.install('0.2.0-alpha.1')
    const command = calls[0]?.args.at(-1) ?? ''
    expect(command).toMatch(/^sh -c '/)
    expect(command).toContain('https://raw.githubusercontent.com/imleon/cotta/v0.2.0-alpha.1/apps/daemon/install.sh')
    // No lookup of the latest release (GitHub API: rate limited, not always reachable).
    // Over SSH it also starts the service, like the command shown to run by hand.
    expect(command).toMatch(/sh -s -- --version 0\.2\.0-alpha\.1'$/)
    expect(command).not.toContain('--no-service')
    expect(manualInstallCommand('0.2.0-alpha.1')).toBe('curl -fsSL https://raw.githubusercontent.com/imleon/cotta/v0.2.0-alpha.1/apps/daemon/install.sh | sh -s -- --version 0.2.0-alpha.1')
    // wget when curl fails, for install.sh as for the release itself.
    expect(command).toContain('|| wget -qO- https://raw.githubusercontent.com/imleon/cotta/v0.2.0-alpha.1/apps/daemon/install.sh')
    await expect(ssh.install('1; rm -rf ~')).rejects.toThrow('Not a release version')
  })

  it('forwards a local port to the daemon, and reports when the connection drops', async () => {
    const root = await tempDir()
    const servers: Server[] = []
    const { spawn, calls } = fakeSpawn((_command, args, child) => {
      // Like `ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`: listen locally until killed or dropped.
      const forward = args[args.indexOf('-L') + 1] ?? ''
      const server = createServer((socket) => socket.end()).listen(Number(forward.split(':')[1]), '127.0.0.1')
      servers.push(server)
      child.onKill = () => server.close()
      return 'stay'
    })
    const drops: string[] = []
    const tunnel = new Ssh({ destination: 'devbox', knownHostsFile: join(root, 'kh'), spawn }).tunnel((message) => drops.push(message))

    const url = await tunnel.open(3000)
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['-N', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=5', `127.0.0.1:${new URL(url).port}:127.0.0.1:3000`]))
    expect(await tunnel.open(3000)).toBe(url)
    expect(calls).toHaveLength(1)

    // The network drops: ssh exits on its own.
    servers[0]?.close()
    calls[0]?.child.finish({ code: 255, stderr: 'Timeout, server devbox not responding.\n' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drops).toEqual(['SSH to devbox failed: Timeout, server devbox not responding.'])

    // Reopening keeps the same local port, so the page's URLs stay the same.
    expect(await tunnel.open(3000)).toBe(url)
    tunnel.close()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drops).toHaveLength(1)
  })
})
