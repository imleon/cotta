import { type ChildProcess, spawn as spawnProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type CliResult, createProcessCli, type DaemonCli } from './machine-connection.js'

/**
 * SSH through the system OpenSSH (stage 4, E5): the user's `~/.ssh/config`, agent and keys, and no SSH secret kept by
 * this app. Always non-interactive (`BatchMode`: keys or agent only) and strict about host keys: a host is trusted
 * when it is in `~/.ssh/known_hosts` or in Cotta's own known_hosts, where it lands only after the user confirmed
 * its fingerprints; a changed key is refused.
 */

const REPOSITORY = 'imleon/cotta'
/** The daemon's command on the host, as install.sh lays it out; not looked up on PATH, which SSH commands rarely get. */
const REMOTE_COTTA = '"$HOME/.cotta/current/bin/cotta"'

type Spawn = typeof spawnProcess

export type SshOptions = {
  /** A `~/.ssh/config` alias, `user@host`, or `ssh://user@host:port`. */
  destination: string
  /** Cotta's own known_hosts, for hosts confirmed in this app. */
  knownHostsFile: string
  /** The user's known_hosts, also trusted. */
  userKnownHostsFile?: string
  sshCommand?: string
  sshKeygenCommand?: string
  spawn?: Spawn
}

export type HostCheck =
  | { status: 'trusted' }
  /** Not known yet: its keys, as received over SSH, for the user to confirm. */
  | { status: 'unknown'; fingerprints: string[]; entries: string }
  | { status: 'failed'; message: string }

function releaseInstallScript(version: string): string {
  if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Error(`Not a release version: ${version}`)
  return `https://raw.githubusercontent.com/${REPOSITORY}/v${version}/apps/daemon/install.sh`
}

/**
 * The one line a user runs on a machine to install `version` of the daemon and start it as a login service: that
 * release's install.sh (it downloads the build from GitHub Releases). Shown for SSH machines, to run by hand.
 */
export function manualInstallCommand(version: string): string {
  return `curl -fsSL ${releaseInstallScript(version)} | sh -s -- --version ${version}`
}

/**
 * The same install as a script this app runs (on this Mac, or over SSH): the same install.sh and version, but a
 * failed download stops it with a message instead of piping nothing into sh, and wget is tried when curl fails.
 * `service: false` leaves the service to the Start step. The version is given rather than looked up (the GitHub API is
 * rate limited and not always reachable) and is the one this app goes with, so every machine runs the same version.
 */
export function installCommand(version: string, options: { service: boolean }): string {
  const url = releaseInstallScript(version)
  return [
    'set -e',
    'command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || { echo "Installing Cotta needs curl or wget on this machine." >&2; exit 1; }',
    'command -v tar >/dev/null 2>&1 || { echo "Installing Cotta needs tar on this machine." >&2; exit 1; }',
    `script=$(curl -fsSL ${url} 2>/dev/null || wget -qO- ${url}) || { echo "Could not download ${url} with curl or wget." >&2; exit 1; }`,
    `printf '%s\\n' "$script" | sh -s -- --version ${version}${options.service ? '' : ' --no-service'}`,
  ].join('\n')
}

/** Shell script printing the daemon's service status and last log lines, for a daemon that did not start. */
export const DIAGNOSE_COMMAND = ['"$HOME/.cotta/current/bin/cotta" service status 2>&1', 'echo', 'echo "--- ~/.cotta/cotta.log (last 20 lines)"', 'tail -n 20 "$HOME/.cotta/cotta.log" 2>&1'].join('; ')

/** Whether a destination is something to hand to `ssh` (not an option, no spaces or control characters). */
export function validDestination(destination: string): boolean {
  return /^[^\s-][^\s]*$/.test(destination) && ![...destination].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)
}

/** One argument quoted for the remote shell (sh, bash, zsh and fish all read `'…'` with `'\''` the same way). */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** Explains a failed ssh run from its stderr. */
export function sshFailure(stderr: string, destination: string): { kind: 'host_unknown' | 'host_changed' | 'auth' | 'other'; message: string } {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .* has changed/.test(stderr))
    return { kind: 'host_changed', message: `The SSH host key of ${destination} changed. Cotta does not connect until you check why and fix ~/.ssh/known_hosts.` }
  if (/No .* host key is known for|Host key verification failed/.test(stderr)) return { kind: 'host_unknown', message: `The SSH host key of ${destination} is not known yet.` }
  if (/Permission denied|Too many authentication failures/.test(stderr))
    return { kind: 'auth', message: `SSH to ${destination} needs a key: Cotta signs in only with keys or ssh-agent, not passwords. Set up key login (ssh-copy-id) and retry.` }
  const line =
    stderr
      .trim()
      .split('\n')
      .filter((text) => !/^Pseudo-terminal|^Warning: Permanently added/.test(text))
      .at(-1) ?? ''
  return { kind: 'other', message: `SSH to ${destination} failed${line ? `: ${line}` : '.'}` }
}

export class Ssh {
  private readonly spawn: Spawn
  readonly destination: string

  constructor(private readonly options: SshOptions) {
    if (!validDestination(options.destination)) throw new Error(`Not an SSH destination: ${options.destination}`)
    this.destination = options.destination
    this.spawn = options.spawn ?? spawnProcess
  }

  private get ssh(): string {
    return this.options.sshCommand ?? 'ssh'
  }

  /** Options for every connection: no prompts, strict host keys from both known_hosts files. */
  baseArgs(): string[] {
    const files = [this.options.userKnownHostsFile ?? '~/.ssh/known_hosts', this.options.knownHostsFile].map((file) => `"${file}"`).join(' ')
    return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${files}`, '-o', 'ConnectTimeout=15']
  }

  /** Arguments to run `command` (a remote shell command line) on the host. */
  commandArgs(command: string): string[] {
    return [...this.baseArgs(), '-T', this.destination, command]
  }

  run(args: string[]): Promise<CliResult> {
    return new Promise((resolve) => {
      const child = this.spawn(this.ssh, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr?.on('data', (chunk) => {
        stderr += chunk
      })
      child.on('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }))
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
  }

  /** Throws the explained failure when `ssh` itself failed (exit 255) rather than the remote command. */
  private check(result: CliResult): CliResult {
    if (result.code === 255 || result.code === null) throw new Error(sshFailure(result.stderr, this.destination).message)
    return result
  }

  /** Whether the host key is trusted; if it is unknown, fetches its keys for the user to confirm. */
  async checkHost(): Promise<HostCheck> {
    const result = await this.run(this.commandArgs('exit 0'))
    if (result.code === 0) return { status: 'trusted' }
    const failure = sshFailure(result.stderr, this.destination)
    // Host key problems other than "unknown" (changed), login without a key, unreachable: nothing to confirm.
    if (failure.kind !== 'host_unknown') return { status: 'failed', message: failure.message }
    // Take the keys the way ssh itself reaches the host (aliases, ProxyJump, ports), into a scratch file only.
    const scratch = mkdtempSync(join(tmpdir(), 'cotta-hostkey-'))
    try {
      const file = join(scratch, 'known_hosts')
      await this.run([
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        `UserKnownHostsFile="${file}"`,
        '-o',
        'GlobalKnownHostsFile=/dev/null',
        '-o',
        'ConnectTimeout=15',
        '-T',
        this.destination,
        'exit 0',
      ])
      let entries = ''
      try {
        entries = readFileSync(file, 'utf8')
      } catch {}
      if (!entries.trim()) return { status: 'failed', message: sshFailure(result.stderr, this.destination).message }
      const listed = await this.keygen(['-l', '-f', file])
      const fingerprints = listed.stdout
        .trim()
        .split('\n')
        .map((line) => line.match(/(SHA256:\S+).*\((\w+)\)\s*$/))
        .filter((match): match is RegExpMatchArray => Boolean(match))
        .map((match) => `${match[2]} ${match[1]}`)
      return { status: 'unknown', fingerprints, entries }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }

  /** Adds host keys the user confirmed to Cotta's known_hosts. */
  trust(entries: string): void {
    mkdirSync(dirname(this.options.knownHostsFile), { recursive: true, mode: 0o700 })
    appendFileSync(this.options.knownHostsFile, entries.endsWith('\n') ? entries : `${entries}\n`, { mode: 0o600 })
  }

  private keygen(args: string[]): Promise<CliResult> {
    return new Promise((resolve) => {
      const child = this.spawn(this.options.sshKeygenCommand ?? 'ssh-keygen', args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      child.stdout?.on('data', (chunk) => {
        stdout += chunk
      })
      child.on('error', (error) => resolve({ code: null, stdout, stderr: error.message }))
      child.on('close', (code) => resolve({ code, stdout, stderr: '' }))
    })
  }

  /** The daemon's `cotta` command on the host. SSH failures reject `available()` and come back as exit 255. */
  cli(): DaemonCli {
    const toArgv = (args: string[]) => this.commandArgs(`exec ${REMOTE_COTTA} ${args.map(shellQuote).join(' ')}`)
    const base = createProcessCli(
      this.ssh,
      toArgv,
      async () => {
        const result = this.check(await this.run(this.commandArgs(`test -x ${REMOTE_COTTA}`)))
        return result.code === 0
      },
      this.spawn,
    )
    return {
      ...base,
      run: async (args) => {
        const result = await base.run(args)
        if (result.code === 255) return { ...result, stderr: sshFailure(result.stderr, this.destination).message }
        return result
      },
    }
  }

  /** The daemon's service status and last log lines on the host. */
  async diagnose(): Promise<string> {
    const result = this.check(await this.run(this.commandArgs(`sh -c ${shellQuote(DIAGNOSE_COMMAND)}`)))
    return `${result.stdout}${result.stderr}`.trim()
  }

  /** Installs `version` of the daemon on the host and starts its service, as `manualInstallCommand` does by hand. */
  async install(version: string): Promise<CliResult> {
    const result = await this.run(this.commandArgs(`sh -c ${shellQuote(installCommand(version, { service: true }))}`))
    if (result.code === 255) return { ...result, stderr: sshFailure(result.stderr, this.destination).message }
    return result
  }

  /**
   * A local port forwarded to the daemon on the host (E6: `ssh -N -L`). Reports its exit when not closed on purpose,
   * so the machine can reconnect.
   */
  tunnel(onExit: (message: string) => void): Tunnel {
    return new Tunnel(this, this.spawn, this.ssh, onExit)
  }
}

export class Tunnel {
  private child: ChildProcess | null = null
  private localPort: number | null = null
  private remotePort: number | null = null
  private opening: Promise<string> | null = null

  constructor(
    private readonly ssh: Ssh,
    private readonly spawn: Spawn,
    private readonly command: string,
    private readonly onExit: (message: string) => void,
  ) {}

  /** The local URL of the daemon listening on `remotePort` on the host, opening the tunnel if it is not open. */
  open(remotePort: number): Promise<string> {
    if (this.child && this.remotePort === remotePort && this.localPort) return Promise.resolve(`http://127.0.0.1:${this.localPort}`)
    this.opening ??= this.start(remotePort).finally(() => {
      this.opening = null
    })
    return this.opening
  }

  private async start(remotePort: number): Promise<string> {
    this.close()
    // Keep the same local port across reconnects when it is still free, so the page's URLs stay the same.
    for (let attempt = 0; attempt < 3; attempt++) {
      const localPort = attempt === 0 && this.localPort && (await portFree(this.localPort)) ? this.localPort : await freePort()
      const args = [
        ...this.ssh.baseArgs(),
        '-N',
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'ServerAliveInterval=5',
        '-o',
        'ServerAliveCountMax=3',
        '-L',
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        this.ssh.destination,
      ]
      const child = this.spawn(this.command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr?.on('data', (chunk) => {
        stderr += chunk
      })
      const exited = new Promise<number | null>((resolve) => {
        child.on('error', () => resolve(null))
        child.on('exit', (code) => resolve(code))
      })
      const listening = await Promise.race([waitForPort(localPort, 20_000), exited.then(() => false)])
      if (listening) {
        this.child = child
        this.localPort = localPort
        this.remotePort = remotePort
        void exited.then(() => {
          if (this.child !== child) return
          this.child = null
          this.onExit(stderr.trim() ? sshFailure(stderr, this.ssh.destination).message : `The SSH connection to ${this.ssh.destination} closed.`)
        })
        return `http://127.0.0.1:${localPort}`
      }
      child.kill()
      // Another process took the port between choosing and binding it: try another.
      if (/Address already in use|cannot listen to port/i.test(stderr)) continue
      throw new Error(stderr.trim() ? sshFailure(stderr, this.ssh.destination).message : `Could not open the SSH tunnel to ${this.ssh.destination}.`)
    }
    throw new Error(`Could not find a free local port for the SSH tunnel to ${this.ssh.destination}.`)
  }

  close(): void {
    const child = this.child
    this.child = null
    child?.kill()
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => resolve(false))
    })
    if (open) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
}
