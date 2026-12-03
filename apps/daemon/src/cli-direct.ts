import { createServer } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { readMachineRecord } from './cloud-registration.js'
import { createCottaDatabase } from './database.js'
import {
  DEFAULT_DIRECT_PORT,
  type DirectConfig,
  directUrl,
  interfaceFor,
  loadOrCreateDirectCertificate,
  localAddresses,
  readDirectConfig,
  readDirectStatus,
  resolveAddress,
  writeDirectConfig,
} from './direct-listener.js'
import { DirectPairError, DirectPairing } from './direct-pairing.js'
import { SqliteSettingsStore } from './settings-store.js'
import { TrustedClientStore } from './trusted-clients.js'

type Io = { log(message: string): void; error(message: string): void; sleep(ms: number): Promise<void>; running(): boolean }

const LISTEN_WAIT_MS = 30_000
const PAIR_WAIT_MS = 10 * 60 * 1000

/** Whether `port` on `host` is free to listen on (asked of the system, not guessed). */
function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })
}

/** A port the system has free on `host`. */
function freePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, host, () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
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

const CONNECT_HELP = `Usage: cotta connect --listen <address> [--pair <code>] [--port <port>]

Lets a Cotta app reach this machine directly, without SSH: the server listens with TLS on the network interface
that holds <address> (the address the app connects to, an IP or host name) and follows that interface when its IP
changes. --pair takes the one-time code the app shows; the app pairs with it once. Run the command the app gives you.`

/**
 * `cotta connect`: turns on the direct listener for the interface behind `--listen` and stores the app's pairing code;
 * the running server picks both up within seconds. Waits until it listens, then until the app has paired.
 */
export async function connectCommand(options: { listen?: string; pair?: string; port?: string }, io: Io): Promise<number> {
  if (!options.listen) {
    io.error(CONNECT_HELP)
    return 1
  }
  const ips = await resolveAddress(options.listen)
  const found = interfaceFor(ips)
  if (!found) {
    io.error(`${options.listen} is not an address of this machine${ips.length && ips[0] !== options.listen ? ` (it resolves to ${ips.join(', ')})` : ''}.`)
    io.error(`This machine's addresses: ${localAddresses().join(', ') || 'none'}. Run the command on the machine the app connects to, with the address it uses.`)
    return 1
  }
  const explicitPort = options.port === undefined ? null : Number(options.port)
  if (explicitPort !== null && !(Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort < 65536)) {
    io.error(`--port must be a port number, not ${options.port}.`)
    return 1
  }
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    const previous = readDirectConfig(settings)
    const status = readDirectStatus(settings)
    let port = explicitPort ?? (previous?.interface === found.name ? previous.port : DEFAULT_DIRECT_PORT)
    // The server may already listen there (running the command again); otherwise the port must be free.
    const alreadyOurs = status?.url === directUrl(found.address, port)
    if (!alreadyOurs && !(await portFree(found.address, port))) {
      if (explicitPort !== null) {
        io.error(`Port ${port} on ${found.address} is in use by another program; choose another with --port.`)
        return 1
      }
      port = await freePort(found.address)
    }
    const certificate = loadOrCreateDirectCertificate()
    const config: DirectConfig = { enabled: true, address: options.listen, interface: found.name, family: found.family, port }
    writeDirectConfig(settings, config)
    let pairExpiresAtMs: number | null = null
    if (options.pair) {
      try {
        pairExpiresAtMs = new DirectPairing(db, new TrustedClientStore(db)).addCode(options.pair).expiresAtMs
      } catch (error) {
        if (error instanceof DirectPairError) {
          io.error('That pairing code is not valid; copy the whole command from the app again.')
          return 1
        }
        throw error
      }
    }
    if (!readMachineRecord()) io.log('This machine is not registered with your Cotta account yet; run `cotta register` so the app can follow its address.')

    const url = directUrl(found.address, port)
    // Just after `service install` (the install command) the server may still be starting.
    if (!io.running()) await waitFor(io, LISTEN_WAIT_MS, () => (io.running() ? true : null))
    if (!io.running()) {
      io.log(`Direct connections are set to ${url} (interface ${found.name}); they start with the Cotta server.`)
      io.log('The server is not running: start it with `cotta service install` (or `cotta start`).')
      return 1
    }
    const listening = await waitFor(io, LISTEN_WAIT_MS, () => {
      const current = readDirectStatus(settings)
      return current?.url === url ? current : null
    })
    if (!listening) {
      const current = readDirectStatus(settings)
      io.error(`The server did not start listening on ${url}${current?.error ? ` (${current.error})` : ''}. Its log: \`cotta service status\`.`)
      return 1
    }
    io.log(`Direct connections on ${url} (interface ${found.name}).`)
    io.log(`Certificate ${certificate.fingerprint}`)
    if (!options.pair || pairExpiresAtMs === null) return 0
    io.log('Waiting for the app to connect…')
    const pairedName = await waitFor(io, Math.min(PAIR_WAIT_MS, pairExpiresAtMs - Date.now()), () => pairedClientName(db, options.pair as string))
    if (pairedName) {
      io.log(`Paired with ${pairedName}. The app can use this machine now.`)
      return 0
    }
    io.log('The app has not connected yet. It can still pair with this code until it expires; you can close this.')
    return 0
  } finally {
    db.close()
  }
}

function pairedClientName(db: DatabaseSync, code: string): string | null {
  const row = db.prepare('SELECT trusted_clients.name AS name FROM direct_pair_codes JOIN trusted_clients ON trusted_clients.client_id = direct_pair_codes.client_id WHERE code = ?').get(code) as
    | { name: string }
    | undefined
  return row?.name ?? null
}

const LISTEN_HELP = `Usage: cotta listen [status|off]

  status   Where direct connections listen (the default)
  off      Stop direct connections; paired apps keep their trust and can be turned back on with \`cotta connect\``

/** `cotta listen`: shows or turns off the direct listener. */
export function listenCommand(args: string[], io: Pick<Io, 'log' | 'error'>): number {
  const [subcommand = 'status'] = args
  if (subcommand !== 'status' && subcommand !== 'off') {
    io.error(LISTEN_HELP)
    return subcommand === 'help' ? 0 : 1
  }
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    if (subcommand === 'off') {
      writeDirectConfig(settings, null)
      io.log('Direct connections are off (the running server stops listening within seconds).')
      return 0
    }
    const config = readDirectConfig(settings)
    if (!config) {
      io.log('Direct connections are off. Turn them on with the command a Cotta app gives you (`cotta connect …`).')
      return 0
    }
    const status = readDirectStatus(settings)
    io.log(`Direct connections for ${config.address} (interface ${config.interface}, port ${config.port}).`)
    io.log(status?.url ? `  Listening: ${status.url}` : `  Not listening${status?.error ? `: ${status.error}` : ' (is the server running?)'}`)
    io.log(`  Certificate: ${loadOrCreateDirectCertificate().fingerprint}`)
    return 0
  } finally {
    db.close()
  }
}
