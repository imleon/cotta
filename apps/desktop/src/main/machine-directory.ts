import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CloudMachine } from '@cotta/shared/cloud-protocol'
import { LOCAL_MACHINE_ID, type MachineSummary } from '../shared/machines.js'
import { DirectMachineConnection, type DirectPin, directOrigin, parseDirectAddress, type SavedDirectMachine } from './direct-connection.js'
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
  /** The user's account's machines (null when signed out or unreachable): where direct machines are now, their names. */
  cloudMachines?: () => Promise<CloudMachine[] | null>
  /** For tests: how SSH runs. */
  ssh?: Partial<Pick<SshOptions, 'sshCommand' | 'sshKeygenCommand' | 'spawn' | 'userKnownHostsFile'>>
}

type Connection = MachineConnection | DirectMachineConnection
type Entry = { summary: () => Omit<MachineSummary, 'state'>; connection: Connection; close(): void }

/** An account machine's direct address as `host:port`, or null when it has none. */
function directAddressOf(machine: CloudMachine): string | null {
  const address = machine.addresses[0]
  if (!address) return null
  const url = new URL(address.url)
  return `${url.hostname.replace(/^\[|\]$/g, '')}:${Number(url.port) || 443}`
}

/** The account's record of a paired machine: same machine key. */
function cloudRecordFor(machines: readonly CloudMachine[], pin: DirectPin): CloudMachine | undefined {
  return machines.find((machine) => machine.fingerprint === pin.machineFingerprint)
}

/** Where the account says a paired machine listens now: an address showing the certificate this app pinned. */
export function cloudAddressFor(machines: readonly CloudMachine[], pin: DirectPin): { host: string; port: number } | null {
  const address = cloudRecordFor(machines, pin)?.addresses.find((candidate) => candidate.certificateFingerprint === pin.certificateFingerprint)
  if (!address) return null
  const url = new URL(address.url)
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 443 }
}

/**
 * The machines this app connects to: this Mac, and the SSH machines the user added (kept in `machines.json`). Each
 * has its own connection; SSH ones reach their daemon through a tunnel the app keeps open while it runs.
 */
export class MachineDirectory {
  private readonly entries = new Map<string, Entry>()
  private readonly listeners = new Set<(machines: MachineSummary[]) => void>()

  constructor(private readonly options: MachineDirectoryOptions) {
    this.add({ summary: () => ({ id: LOCAL_MACHINE_ID, kind: 'local', label: 'This Mac' }), connection: options.local, close: () => {} })
    const saved = this.readList()
    for (const machine of saved.ssh) this.add(this.sshEntry(machine))
    this.direct = new Map(saved.direct.map((machine) => [machine.id, machine]))
    for (const machine of saved.direct) this.add(this.directEntry(machine.id))
  }

  /** Direct machines as saved (pin, pending code); entries read and update them here. */
  private direct = new Map<string, SavedDirectMachine>()
  /** The user's account's machines, as last read (empty when signed out). */
  private account: CloudMachine[] = []

  /**
   * The account's machines this app has not added: not this Mac, not an SSH or direct machine here (by machine key),
   * and not one being paired at its address. A new install, or another Mac, shows them so each can be paired.
   */
  private unpaired(): MachineSummary[] {
    const known = new Set<string>()
    const addresses = new Set<string>()
    for (const entry of this.entries.values()) {
      const connection = entry.connection as Partial<Pick<MachineConnection, 'knownFingerprint'>>
      const fingerprint = connection.knownFingerprint?.() ?? null
      if (fingerprint) known.add(fingerprint)
    }
    for (const machine of this.direct.values()) {
      if (machine.pin) known.add(machine.pin.machineFingerprint)
      addresses.add(`${machine.host}:${machine.port}`)
    }
    return this.account
      .filter((machine) => !known.has(machine.fingerprint))
      .flatMap((machine) => {
        const address = directAddressOf(machine)
        if (address && addresses.has(address)) return []
        return [{ id: `account-${machine.machineId}`, kind: 'account' as const, label: machine.name, state: { phase: 'unpaired' as const, address, online: machine.online } }]
      })
  }

  private get listFile(): string {
    return join(this.options.dataDir, 'machines.json')
  }

  private readList(): { ssh: SavedMachine[]; direct: SavedDirectMachine[] } {
    try {
      const parsed = JSON.parse(readFileSync(this.listFile, 'utf8')) as { ssh?: SavedMachine[]; direct?: SavedDirectMachine[] }
      return {
        ssh: (parsed.ssh ?? []).filter((machine) => typeof machine.id === 'string' && validDestination(machine.destination)),
        direct: (parsed.direct ?? []).filter((machine) => typeof machine.id === 'string' && parseDirectAddress(`${machine.host}:${machine.port}`) !== null),
      }
    } catch {
      return { ssh: [], direct: [] }
    }
  }

  private save(): void {
    const ssh = [...this.entries.values()]
      .map((entry) => entry.summary())
      .filter((summary) => summary.kind === 'ssh')
      .map((summary) => ({ id: summary.id, destination: summary.label }))
    const direct = [...this.direct.values()]
    mkdirSync(dirname(this.listFile), { recursive: true, mode: 0o700 })
    writeFileSync(this.listFile, `${JSON.stringify({ ssh, direct }, null, 2)}\n`, { mode: 0o600 })
  }

  private directEntry(id: string): Entry {
    const saved = () => this.direct.get(id) as SavedDirectMachine
    const address = () => {
      const machine = saved()
      return machine.port === 3443 ? machine.host : `${machine.host}:${machine.port}`
    }
    const label = () => saved().name ?? address()
    const cloudMachines = this.options.cloudMachines
    const connection = new DirectMachineConnection({
      saved,
      save: (updated) => {
        const before = this.direct.get(id)
        this.direct.set(id, updated)
        this.save()
        // A new name or address shows at once; a state change emits on its own.
        if (before?.name !== updated.name || before?.host !== updated.host || before?.port !== updated.port) this.emit()
      },
      locate: cloudMachines
        ? async (pin) => {
            const machines = await cloudMachines()
            return machines ? cloudAddressFor(machines, pin) : null
          }
        : undefined,
      identity: this.options.shared.identity,
      daemonVersion: this.options.daemonVersion,
      label,
      clientName: this.options.shared.clientName,
      now: this.options.shared.now,
      probe: { intervalMs: 5000, timeoutMs: 4000 },
      reconnectDelaysMs: this.options.shared.reconnectDelaysMs,
    })
    return {
      summary: () => ({ id, kind: 'direct', label: label(), address: directOrigin(saved().host, saved().port).replace(/^https:\/\//, '') }),
      connection,
      close: () => connection.dispose(),
    }
  }

  /** Adds a machine reached directly at `host[:port]` and shows the command to run on it. */
  addDirect(address: string): { id: string } | { error: string } {
    const parsed = parseDirectAddress(address)
    if (!parsed) return { error: 'Enter the address this Mac reaches the machine at: an IP or host name, optionally with :port.' }
    const existing = [...this.direct.values()].find((machine) => machine.host === parsed.host && machine.port === parsed.port)
    if (existing) return { id: existing.id }
    const id = `direct-${randomBytes(6).toString('base64url')}`
    this.direct.set(id, { id, ...parsed })
    const entry = this.directEntry(id)
    this.add(entry)
    this.save()
    this.emit()
    void entry.connection.refresh()
    return { id }
  }

  private add(entry: Entry): void {
    this.entries.set(entry.summary().id, entry)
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
    return { summary: () => ({ id: saved.id, kind: 'ssh', label: saved.destination }), connection, close: () => tunnel.close() }
  }

  list(): MachineSummary[] {
    return [...[...this.entries.values()].map((entry) => ({ ...entry.summary(), state: entry.connection.current() })), ...this.unpaired()]
  }

  get(id: string): Connection | undefined {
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
    const existing = [...this.entries.values()].map((entry) => entry.summary()).find((summary) => summary.kind === 'ssh' && summary.label === trimmed)
    if (existing) return { id: existing.id }
    const id = `ssh-${randomBytes(6).toString('base64url')}`
    const entry = this.sshEntry({ id, destination: trimmed })
    this.add(entry)
    this.save()
    this.emit()
    void entry.connection.refresh()
    return { id }
  }

  /**
   * Forgets an SSH or direct machine: closes its connection and drops what this app pinned. The daemon there keeps
   * running (and keeps trusting this app until revoked there with `cotta clients revoke`).
   */
  remove(id: string): void {
    const entry = this.entries.get(id)
    const kind = entry?.summary().kind
    if (!entry || (kind !== 'ssh' && kind !== 'direct')) return
    entry.connection.dispose()
    entry.close()
    this.entries.delete(id)
    this.direct.delete(id)
    rmSync(join(this.options.dataDir, 'machines', `${id}.json`), { force: true })
    this.save()
    this.emit()
  }

  /**
   * Takes the names (and addresses, for machines not connected now) the user's account has for paired direct machines.
   * A connected machine keeps its address: it moves only when it stops answering there.
   */
  async syncFromCloud(): Promise<void> {
    const machines = await this.options.cloudMachines?.()
    if (!machines) return
    this.account = machines
    for (const [id, machine] of this.direct) {
      if (!machine.pin) continue
      const record = cloudRecordFor(machines, machine.pin)
      if (!record) continue
      const connected = this.entries.get(id)?.connection.current().phase === 'ready'
      const moved = connected ? null : cloudAddressFor(machines, machine.pin)
      const updated = { ...machine, name: record.name, ...(moved ?? {}) }
      if (updated.name === machine.name && updated.host === machine.host && updated.port === machine.port) continue
      this.direct.set(id, updated)
      if (moved && (moved.host !== machine.host || moved.port !== machine.port)) void this.entries.get(id)?.connection.act('retry')
    }
    this.save()
    this.emit()
  }

  /** Signed out: the account's machines are no longer listed. */
  forgetAccount(): void {
    if (this.account.length === 0) return
    this.account = []
    this.emit()
  }

  refreshAll(): void {
    for (const entry of this.entries.values()) void entry.connection.refresh()
  }

  closeAll(): void {
    for (const entry of this.entries.values()) entry.close()
  }
}
