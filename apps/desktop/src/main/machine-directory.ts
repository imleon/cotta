import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { LOCAL_MACHINE_ID, type MachineSummary } from '../shared/machines.js'
import { type DaemonStatus, MachineConnection, type MachineConnectionOptions } from './machine-connection.js'
import { type HostCheck, manualInstallCommand, Ssh, type SshOptions, validDestination } from './ssh.js'

type SavedMachine = { id: string; destination: string }

export type MachineDirectoryOptions = {
  /** Where the list of SSH machines, their known keys and Cotta's known_hosts are kept. */
  dataDir: string
  /** The machine on this Mac. */
  local: MachineConnection
  /** What every connection shares: this app's identity, the browser, fetch, timings. */
  shared: Pick<MachineConnectionOptions, 'identity' | 'openExternal' | 'fetch' | 'now' | 'clientName' | 'pollIntervalMs' | 'reconnectDelaysMs'>
  /** The daemon release SSH machines install: the one this app bundles, so every machine runs the same version. */
  daemonVersion: string
  /** For tests: how SSH runs. */
  ssh?: Partial<Pick<SshOptions, 'sshCommand' | 'sshKeygenCommand' | 'spawn' | 'userKnownHostsFile'>>
}

type Entry = { summary: Omit<MachineSummary, 'state'>; connection: MachineConnection; close(): void }

/**
 * The machines this app connects to: this Mac, and the SSH machines the user added (kept in `machines.json`). Each
 * has its own connection; SSH ones reach their daemon through a tunnel the app keeps open while it runs.
 */
export class MachineDirectory {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<(machines: MachineSummary[]) => void>()

  constructor(private readonly options: MachineDirectoryOptions) {
    this.add({ summary: { id: LOCAL_MACHINE_ID, kind: 'local', label: 'This Mac' }, connection: options.local, close: () => {} })
    for (const saved of this.saved()) this.add(this.sshEntry(saved))
  }

  private get listFile(): string {
    return join(this.options.dataDir, 'machines.json')
  }

  private saved(): SavedMachine[] {
    try {
      const parsed = JSON.parse(readFileSync(this.listFile, 'utf8')) as { ssh?: SavedMachine[] }
      return (parsed.ssh ?? []).filter((machine) => typeof machine.id === 'string' && validDestination(machine.destination))
    } catch {
      return []
    }
  }

  private save(): void {
    const ssh = [...this.entries.values()].filter((entry) => entry.summary.kind === 'ssh').map((entry) => ({ id: entry.summary.id, destination: entry.summary.label }))
    mkdirSync(dirname(this.listFile), { recursive: true, mode: 0o700 })
    writeFileSync(this.listFile, `${JSON.stringify({ ssh }, null, 2)}\n`, { mode: 0o600 })
  }

  private add(entry: Entry): void {
    this.entries.set(entry.summary.id, entry)
    entry.connection.subscribe(() => this.emit())
  }

  private sshEntry(saved: SavedMachine): Entry {
    const ssh = new Ssh({ destination: saved.destination, knownHostsFile: join(this.options.dataDir, 'known_hosts'), ...this.options.ssh })
    let pendingHostKeys: Extract<HostCheck, { status: 'unknown' }> | null = null
    let hostTrusted = false
    let connection: MachineConnection | null = null
    const tunnel = ssh.tunnel((message) => connection?.connectionLost(message))
    connection = new MachineConnection({
      ...this.options.shared,
      cli: ssh.cli(),
      label: saved.destination,
      knownMachineFile: join(this.options.dataDir, 'machines', `${saved.id}.json`),
      startArgs: ['service', 'install'],
      install: () => ssh.install(this.options.daemonVersion),
      manualInstallCommand: manualInstallCommand(this.options.daemonVersion),
      diagnose: () => ssh.diagnose(),
      probe: { intervalMs: 5000, timeoutMs: 4000 },
      onLost: () => tunnel.close(),
      preflight: async () => {
        if (hostTrusted) return null
        const check = await ssh.checkHost()
        if (check.status === 'failed') throw new Error(check.message)
        if (check.status === 'unknown') {
          pendingHostKeys = check
          return { phase: 'host_unknown', fingerprints: check.fingerprints }
        }
        hostTrusted = true
        return null
      },
      // The user confirmed the fingerprints shown: keep exactly those keys.
      trustHost: () => {
        if (pendingHostKeys) ssh.trust(pendingHostKeys.entries)
        pendingHostKeys = null
      },
      connect: (status: DaemonStatus) => {
        const port = Number(new URL(status.url as string).port)
        if (!port) throw new Error(`${saved.destination} reported its daemon at ${status.url}, which has no port.`)
        return tunnel.open(port)
      },
    })
    return { summary: { id: saved.id, kind: 'ssh', label: saved.destination }, connection, close: () => tunnel.close() }
  }

  list(): MachineSummary[] {
    return [...this.entries.values()].map((entry) => ({ ...entry.summary, state: entry.connection.current() }))
  }

  get(id: string): MachineConnection | undefined {
    return this.entries.get(id)?.connection
  }

  subscribe(listener: (machines: MachineSummary[]) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(): void {
    const machines = this.list()
    for (const listener of this.listeners) listener(machines)
  }

  /** Adds an SSH machine and starts connecting to it. */
  addSsh(destination: string): { id: string } | { error: string } {
    const trimmed = destination.trim()
    if (!validDestination(trimmed)) return { error: 'Enter an SSH host: a ~/.ssh/config alias, user@host, or ssh://user@host:port.' }
    const existing = [...this.entries.values()].find((entry) => entry.summary.kind === 'ssh' && entry.summary.label === trimmed)
    if (existing) return { id: existing.summary.id }
    const id = `ssh-${randomBytes(6).toString('base64url')}`
    const entry = this.sshEntry({ id, destination: trimmed })
    this.add(entry)
    this.save()
    this.emit()
    void entry.connection.refresh()
    return { id }
  }

  /** Forgets an SSH machine: closes its tunnel and drops its known key. The daemon there keeps running. */
  remove(id: string): void {
    const entry = this.entries.get(id)
    if (entry?.summary.kind !== 'ssh') return
    entry.connection.dispose()
    entry.close()
    this.entries.delete(id)
    rmSync(join(this.options.dataDir, 'machines', `${id}.json`), { force: true })
    this.save()
    this.emit()
  }

  refreshAll(): void {
    for (const entry of this.entries.values()) void entry.connection.refresh()
  }

  closeAll(): void {
    for (const entry of this.entries.values()) entry.close()
  }
}
