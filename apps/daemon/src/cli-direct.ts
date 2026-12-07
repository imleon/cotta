import { createServer } from 'node:net'
import { readMachineRecord } from './cloud-registration.js'
import { createCottaDatabase } from './database.js'
import {
  addDirectListener,
  DEFAULT_DIRECT_PORT,
  directUrl,
  interfaceFor,
  LOOPBACK_HOST,
  loadOrCreateDirectCertificate,
  localAddresses,
  readDirectConfig,
  readDirectStatus,
  removeDirectListeners,
  resolveAddress,
  writeDirectConfig,
} from './direct-listener.js'
import { SqliteSettingsStore } from './settings-store.js'

type Io = { log(message: string): void; error(message: string): void; sleep(ms: number): Promise<void>; running(): boolean }

const LISTEN_WAIT_MS = 30_000

/** A port the system hands out free on `host` that is also free on loopback (all of Cotta's listeners share one). */
async function freePortOn(host: string): Promise<number | null> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await new Promise<number | null>((resolve) => {
      const probe = createServer()
      probe.once('error', () => resolve(null))
      probe.listen(0, host, () => {
        const address = probe.address()
        probe.close(() => resolve(typeof address === 'object' && address ? address.port : null))
      })
    })
    if (port === null) return null
    if (await portFree(LOOPBACK_HOST, port)) return port
  }
  return null
}

/** Whether `port` on `host` is free to listen on (asked of the system, not guessed). */
function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })
}

async function waitFor<T>(io: Io, timeoutMs: number, read: () => T | null): Promise<T | null> {
  for (let waited = 0; waited <= timeoutMs; waited += 500) {
    const value = read()
    if (value !== null) return value
    await io.sleep(500)
  }
  return null
}

const CONNECT_HELP = `Usage: cotta connect --listen <address> [--port <port>]
       cotta connect --remove <address or interface>

Lets the Cotta apps of this machine's account reach it directly. --listen adds the network interface that holds
<address> (the address the apps connect to, an IP or host name); the server listens there with TLS and follows the
interface when its IP changes. Run it once for each network your apps come from. It always listens on loopback
(127.0.0.1) for the app on this machine. All listeners share one port (--port changes it, for all of them).
--remove stops listening on an interface; so can your Cotta account, from the console.
Any app signed in to the account can use this machine; none can while it is on no account (cotta register).`

/** Where the server listens for `interface` now, and why not when it does not. */
function listenerStatus(settings: SqliteSettingsStore, name: string): { url: string | null; error: string | null } | null {
  return readDirectStatus(settings)?.listeners.find((listener) => listener.interface === name) ?? null
}

/**
 * `cotta connect --listen`: adds the interface behind the address to the direct listeners; the running server picks it
 * up within seconds, and the command waits until it listens. `--remove` takes one away.
 */
export async function connectCommand(options: { listen?: string; remove?: string; port?: string }, io: Io): Promise<number> {
  if (options.remove) return removeCommand(options.remove, io)
  if (!options.listen) {
    io.error(CONNECT_HELP)
    return 1
  }
  const ips = await resolveAddress(options.listen)
  const found = interfaceFor(ips)
  if (!found) {
    io.error(`${options.listen} is not an address of this machine${ips.length && ips[0] !== options.listen ? ` (it resolves to ${ips.join(', ')})` : ''}.`)
    io.error(`This machine's addresses: ${localAddresses().join(', ') || 'none'}. Run the command on the machine the apps connect to, with the address they use.`)
    return 1
  }
  if (found.address === LOOPBACK_HOST || found.address === '::1') {
    io.log(`Cotta always listens on loopback (${LOOPBACK_HOST}) for the app on this machine; nothing to add.`)
    return 0
  }
  const explicitPort = options.port === undefined ? null : Number(options.port)
  if (explicitPort !== null && !(Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort < 65536)) {
    io.error(`--port must be a port number, not ${options.port}.`)
    return 1
  }
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    const config = readDirectConfig(settings)
    let port = explicitPort ?? config.port ?? DEFAULT_DIRECT_PORT
    // The server may already listen there (running the command again); otherwise the port must be free there. One Cotta
    // chose (another user's Cotta on this host may hold it) moves to a free one, and every listener with it.
    let moved = false
    if (listenerStatus(settings, found.name)?.url !== directUrl(found.address, port) && !(await portFree(found.address, port))) {
      const free = explicitPort === null && !config.portFixed ? await freePortOn(found.address) : null
      if (free === null) {
        io.error(`Port ${port} on ${found.address} is in use by another program. All of Cotta's listeners share one port: choose another with --port.`)
        return 1
      }
      io.log(`Port ${port} on ${found.address} is in use by another program (another user's Cotta?); Cotta moves to port ${free}.`)
      port = free
      moved = true
    }
    const url = directUrl(found.address, port)
    const certificate = loadOrCreateDirectCertificate()
    addDirectListener(
      settings,
      { interface: found.name, family: found.family, address: options.listen, addedAtMs: Date.now() },
      explicitPort !== null ? { port: explicitPort, fixed: true } : moved ? { port, fixed: false } : undefined,
    )
    if (!readMachineRecord()) io.log('This machine is not on a Cotta account yet: run `cotta register`, then the apps of that account can use it.')

    // Just after `service install` (the install command) the server may still be starting.
    if (!io.running()) await waitFor(io, LISTEN_WAIT_MS, () => (io.running() ? true : null))
    if (!io.running()) {
      io.log(`Direct connections are set to ${url} (interface ${found.name}); they start with the Cotta server.`)
      io.log('The server is not running: start it with `cotta service install` (or `cotta start`).')
      return 1
    }
    const listening = await waitFor(io, LISTEN_WAIT_MS, () => (listenerStatus(settings, found.name)?.url === url ? true : null))
    if (!listening) {
      const error = listenerStatus(settings, found.name)?.error
      io.error(`The server did not start listening on ${url}${error ? ` (${error})` : ''}. Its log: \`cotta service status\`.`)
      return 1
    }
    io.log(`Direct connections on ${url} (interface ${found.name}).`)
    io.log(`Certificate ${certificate.fingerprint}`)
    return 0
  } finally {
    db.close()
  }
}

/** `cotta connect --remove`: stops listening on an interface, named or by an address on it (or the one typed for it). */
async function removeCommand(target: string, io: Pick<Io, 'log' | 'error'>): Promise<number> {
  const found = interfaceFor(await resolveAddress(target))
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    const removed = removeDirectListeners(settings, (listener) => listener.interface === target || listener.address === target || listener.interface === found?.name)
    if (!removed.length) {
      io.error(`Cotta does not listen on ${target}. \`cotta listen\` shows where it does.`)
      return 1
    }
    io.log(`No longer listening on ${[...new Set(removed.map((listener) => listener.interface))].join(', ')} (the running server stops within seconds).`)
    return 0
  } finally {
    db.close()
  }
}

const LISTEN_HELP = `Usage: cotta listen [status|off]

  status   Where direct connections listen (the default)
  off      Stop listening on every interface but loopback (add them again with \`cotta connect --listen\`)`

/** `cotta listen`: shows where direct connections listen, or stops all but loopback. */
export function listenCommand(args: string[], io: Pick<Io, 'log' | 'error'>): number {
  const [subcommand = 'status'] = args
  if (subcommand !== 'status' && subcommand !== 'off') {
    io.error(LISTEN_HELP)
    return subcommand === 'help' ? 0 : 1
  }
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    const config = readDirectConfig(settings)
    if (subcommand === 'off') {
      writeDirectConfig(settings, { ...config, listeners: [] })
      io.log('Direct connections now listen on loopback only (the running server stops the others within seconds).')
      return 0
    }
    const statuses = readDirectStatus(settings)?.listeners ?? []
    const line = (name: string | null, typed: string | null) => {
      const status = statuses.find((candidate) => candidate.interface === name)
      const where = status?.url ? status.url : `not listening${status?.error ? `: ${status.error}` : ' (is the server running?)'}`
      return `  ${name ?? 'loopback'}${typed ? ` (${typed})` : ''}: ${where}`
    }
    io.log(`Direct connections, port ${config.port ?? DEFAULT_DIRECT_PORT}:`)
    io.log(line(null, null))
    for (const listener of config.listeners) io.log(line(listener.interface, listener.address))
    if (!config.listeners.length) io.log('  No network interfaces: add one with `cotta connect --listen <address>`.')
    io.log(`Certificate: ${loadOrCreateDirectCertificate().fingerprint}`)
    return 0
  } finally {
    db.close()
  }
}
