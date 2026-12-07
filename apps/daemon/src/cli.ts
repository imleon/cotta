import { spawn } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  acquireServerLock,
  assertNoLegacyDatabase,
  cottaHome,
  cottaVersion,
  databasePath,
  isServerLocked,
  listeningUrl,
  lockFilePath,
  logFilePath,
  type PidRecord,
  pidFilePath,
  readPidRecord,
  releaseServerLock,
} from './cotta-home.js'

const HELP = `Usage: cotta <command> [options]

Commands:
  start [-f|--foreground]                          Start the server: through its service when installed, else in the
                                                   background (-f: in this terminal)
  stop                                             Stop the running server (its service does not restart it)
  restart                                          Stop, then start as above
  status [--json]                                  Show whether the server is running (--json: for clients such as Desktop)
  identity                                         Show this machine's identity fingerprint
  register [--cloud <url>] [--name <name>] [--replace]
                                                   Register this machine to your Cotta cloud account (--replace: again,
                                                   when the account no longer has it; the old record stays until then)
  connect --listen <address> [--port <port>]       Let your Cotta apps reach this machine directly at <address>
  connect --remove <address or interface>          Stop listening there
  listen [status|off]                              Show where direct connections listen, or stop all but loopback
  env [detect|show]                                Detect the PATH the server runs tools with (from your login shell)
  service install|uninstall|status                 Run the server as your login service (LaunchAgent / systemd user unit)
  uninstall [-y|--yes]                             Stop, delete ~/.cotta and the cotta command
  help                                             Show this help

Options:
  -v, --version   Print the version
  -h, --help      Show this help

Environment: HOST, PORT, COTTA_DB_PATH (default ~/.cotta/cotta.sqlite), COTTA_CLOUD_URL`

const START_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 5_000

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

function logTail(lines = 20): string {
  if (!existsSync(logFilePath())) return ''
  return readFileSync(logFilePath(), 'utf8').trimEnd().split('\n').slice(-lines).join('\n')
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim())
  } finally {
    rl.close()
  }
}

function reportAlreadyRunning(record: PidRecord | null): number {
  const url = record && listeningUrl(record)
  console.error(record ? `Cotta is already running${url ? ` at ${url}` : ''} (pid ${record.pid}).` : 'Cotta is already running.')
  return 1
}

/** The running server's record, or null when no server holds the lock (the next lock holder clears a stale pidfile). */
function runningServer(): { record: PidRecord | null } | null {
  return isServerLocked() ? { record: readPidRecord() } : null
}

/** Whether the server answers where it listens; one still setting up has no port to ask yet. */
function responds(record: PidRecord): Promise<boolean> {
  const url = listeningUrl(record)
  if (!url) return Promise.resolve(false)
  return fetch(`${url}/api/v2/machine/health`, { signal: AbortSignal.timeout(3000) })
    .then((response) => response.ok)
    .catch(() => false)
}

async function startForeground(): Promise<number> {
  // runServer's lock is the single decision point; a pre-check here would only reintroduce a race.
  const { runServer } = await import('./index.js')
  if (await runServer()) return 0
  return reportAlreadyRunning(readPidRecord())
}

/**
 * Checks before handing the server to a background process or a service, under the lock so a concurrent start never
 * runs them alongside us; null when done, else the exit code.
 */
async function prepareStart(): Promise<number | null> {
  if (!acquireServerLock()) return reportAlreadyRunning(readPidRecord())
  try {
    assertNoLegacyDatabase()
  } finally {
    releaseServerLock()
  }
  return null
}

/**
 * Starts the server in the background: through the installed service when there is one, so launchd or systemd keeps it
 * (a server spawned here dies with whatever ran this, such as a CI job), else as a detached process.
 */
async function startBackground(): Promise<number> {
  // The daemon's own lock still rejects anyone who slips in between setup and spawn.
  const prepared = await prepareStart()
  if (prepared !== null) return prepared

  const viaService = (await import('./service.js')).startService({ log: console.log, error: console.error })
  if (viaService === 0) return awaitStart(null, ' by its service')
  if (viaService !== 'none') return viaService

  mkdirSync(dirname(logFilePath()), { recursive: true })
  const logFd = openSync(logFilePath(), 'a')
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'start', '--foreground'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
  })
  closeSync(logFd)
  let exitCode: number | null = null
  child.once('exit', (code) => {
    exitCode = code ?? 1
  })
  child.unref()
  return awaitStart({ pid: child.pid, exited: () => exitCode }, '')
}

/**
 * Waits for the server to answer: the `child` spawned here, or with none any server (a service's may restart before it
 * answers).
 */
async function awaitStart(child: { pid: number | undefined; exited: () => number | null } | null, how: string): Promise<number> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const exitCode = child?.exited() ?? null
    if (exitCode !== null) {
      console.error(`Cotta failed to start (exit ${exitCode}). Last log lines from ${logFilePath()}:`)
      console.error(logTail())
      return 1
    }
    const record = readPidRecord()
    if (record && (!child || record.pid === child.pid) && (await responds(record))) {
      console.log(`Cotta started${how} at ${listeningUrl(record)} (pid ${record.pid}).`)
      console.log(`Logs: ${logFilePath()}`)
      return 0
    }
    await sleep(200)
  }
  console.error(`Cotta has not answered yet; run \`cotta status\` later. Last log lines from ${logFilePath()}:`)
  console.error(logTail())
  return 1
}

async function stop(): Promise<number> {
  const running = runningServer()
  if (!running) {
    console.log('Cotta is not running.')
    return 0
  }
  const { record } = running
  if (!record) {
    console.error(`Cotta holds the lock but has not written ${pidFilePath()} yet; retry in a moment.`)
    return 1
  }
  signal(record.pid, 'SIGTERM')
  if (!(await waitForLockRelease())) {
    // Escalate only while the lock is still held by the same recorded server, so a reused pid is never killed.
    if (readPidRecord()?.pid === record.pid) signal(record.pid, 'SIGKILL')
    if (!(await waitForLockRelease())) {
      console.error(`Cotta (pid ${record.pid}) did not stop; it still holds ${lockFilePath()}.`)
      return 1
    }
  }
  console.log(`Cotta stopped (pid ${record.pid}).`)
  return 0
}

/** A server that exits between the lock check and the signal is already stopping; the lock wait confirms it. */
function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

async function waitForLockRelease(): Promise<boolean> {
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (isServerLocked()) {
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
  return true
}

/**
 * Machine-readable status for clients that manage this daemon (Desktop locally, or over SSH): where it listens, who it
 * is, and whether it is registered. Always exits 0 with one JSON object; `running` says whether it answers.
 */
async function statusJson(): Promise<number> {
  const [{ loadOrCreateMachineIdentity }, { readMachineRecord }, direct] = await Promise.all([import('./machine-identity.js'), import('./cloud-registration.js'), directStatus()])
  const identity = loadOrCreateMachineIdentity()
  const registration = readMachineRecord()
  const running = runningServer()
  const record = running?.record ?? null
  const answering = record ? await responds(record) : false
  console.log(
    JSON.stringify({
      version: cottaVersion(),
      running: answering,
      url: record && answering ? listeningUrl(record) : null,
      pid: record?.pid ?? null,
      machine: {
        publicKey: identity.publicKey,
        fingerprint: identity.fingerprint,
        machineId: registration?.machineId ?? null,
        cloudUrl: registration?.cloudUrl ?? null,
        accountId: registration?.accountId ?? null,
      },
      database: databasePath(),
      direct,
    }),
  )
  return 0
}

/**
 * Direct connections, for `status --json`: the loopback URL the app on this machine uses, every interface listened on
 * and the certificate apps pin. The URLs are where the running server last reported listening (null when it does not).
 */
async function directStatus(): Promise<{
  port: number | null
  loopbackUrl: string | null
  certificateFingerprint: string
  listeners: Array<{ interface: string; address: string; addedAtMs: number; url: string | null; error: string | null }>
}> {
  const [{ createCottaDatabase }, { SqliteSettingsStore }, listener] = await Promise.all([import('./database.js'), import('./settings-store.js'), import('./direct-listener.js')])
  const db = createCottaDatabase(undefined, { cache: false })
  try {
    const settings = new SqliteSettingsStore(db)
    const config = listener.readDirectConfig(settings)
    const statuses = listener.readDirectStatus(settings)?.listeners ?? []
    const status = (name: string | null) => statuses.find((candidate) => candidate.interface === name)
    return {
      port: config.port,
      loopbackUrl: status(null)?.url ?? null,
      certificateFingerprint: listener.loadOrCreateDirectCertificate().fingerprint,
      listeners: config.listeners.map((entry) => ({
        interface: entry.interface,
        address: entry.address,
        addedAtMs: entry.addedAtMs,
        url: status(entry.interface)?.url ?? null,
        error: status(entry.interface)?.error ?? null,
      })),
    }
  } finally {
    db.close()
  }
}

async function status(): Promise<number> {
  const running = runningServer()
  if (!running) {
    console.log('Cotta is not running.')
    return 3
  }
  const { record } = running
  if (!record) {
    console.log('Cotta is starting.')
    return 0
  }
  const uptimeMinutes = Math.floor((Date.now() - record.startedAt) / 60_000)
  console.log(`Cotta is ${(await responds(record)) ? 'running' : 'starting'}.`)
  console.log(`  URL:      ${listeningUrl(record) ?? '(not listening yet)'}`)
  console.log(`  PID:      ${record.pid}`)
  console.log(`  Uptime:   ${Math.floor(uptimeMinutes / 60)}h ${uptimeMinutes % 60}m`)
  console.log(`  Database: ${databasePath()}`)
  console.log(`  Logs:     ${logFilePath()}`)
  return 0
}

async function uninstall(yes: boolean): Promise<number> {
  const home = cottaHome()
  // stop() targets the COTTA_DB_PATH instance while rmSync targets ~/.cotta; refuse rather than delete a live database.
  if (process.env.COTTA_DB_PATH) {
    console.error(`Unset COTTA_DB_PATH before uninstalling; uninstall only manages the default ${home} instance.`)
    return 1
  }
  if (!yes) {
    if (!stdin.isTTY) {
      console.error('Refusing to uninstall without a terminal. Re-run with --yes to confirm.')
      return 1
    }
    console.log(`This stops Cotta, removes its service, deletes ${home} (database, logs, installed versions) and the cotta command.`)
    console.log('Claude Code transcripts are not touched.')
    if (!(await confirm('Continue? [y/N] '))) {
      console.log('Aborted.')
      return 1
    }
  }

  if ((await stop()) !== 0) {
    console.error(`Left ${home} in place because Cotta is still running.`)
    return 1
  }
  ;(await import('./service.js')).uninstallService({ log: console.log, error: console.error })
  rmSync(home, { recursive: true, force: true })
  console.log(`Deleted ${home}.`)

  // install.sh put the install under ~/.cotta (now gone) and linked it from ~/.local/bin.
  const link = join(homedir(), '.local', 'bin', 'cotta')
  if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { force: true })
  console.log(`Removed ${link}.`)
  return 0
}

/** The command a service runs: the install's launcher when there is one (it survives upgrades), else this CLI. */
function serviceStartCommand(): string[] | null {
  const entry = fileURLToPath(import.meta.url)
  if (entry.endsWith('.ts')) return null
  const installRoot = process.env.COTTA_INSTALL_ROOT
  if (installRoot) return [join(installRoot, 'bin', 'cotta'), 'start', '--foreground']
  return [process.execPath, '--disable-warning=ExperimentalWarning', entry, 'start', '--foreground']
}

async function serviceCommand(args: string[]): Promise<number> {
  const io = { log: console.log, error: console.error }
  const service = await import('./service.js')
  const [subcommand = 'status'] = args
  if (subcommand === 'status') return service.serviceStatus(io)
  if (subcommand === 'uninstall') return service.uninstallService(io)
  if (subcommand !== 'install') {
    console.error(`Unknown service command: ${subcommand}. Use install, uninstall or status.`)
    return 1
  }
  const command = serviceStartCommand()
  if (!command) {
    console.error('Install a built Cotta (install.sh) to run it as a service; a source checkout is started with `npm run dev`.')
    return 1
  }
  // The service starts its own server; one started by `cotta start` would hold the lock and make it fail.
  if (runningServer() && (await stop()) !== 0) return 1
  const prepared = await prepareStart()
  if (prepared !== null) return prepared
  const { detectEnvironment, readDetectedEnvironment } = await import('./environment.js')
  let environment = readDetectedEnvironment()
  if (!environment) {
    environment = await detectEnvironment()
    if (environment) console.log(`Detected the environment of your login shell (${environment.shell}).`)
    else console.error("Could not read PATH from your login shell; the service uses this shell's PATH. Run `cotta env detect` and reinstall to change it.")
  }
  return service.installService({ command, environment: service.serviceEnvironment(environment?.path ?? null), logPath: logFilePath() }, io)
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      foreground: { type: 'boolean', short: 'f' },
      yes: { type: 'boolean', short: 'y' },
      cloud: { type: 'string' },
      name: { type: 'string' },
      replace: { type: 'boolean' },
      listen: { type: 'string' },
      remove: { type: 'string' },
      port: { type: 'string' },
      json: { type: 'boolean' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.version) {
    console.log(cottaVersion())
    return 0
  }
  const [command] = positionals
  switch (command) {
    case 'start':
      return values.foreground ? startForeground() : startBackground()
    case 'stop':
      return stop()
    case 'restart':
      return (await stop()) === 0 ? startBackground() : 1
    case 'status':
      return values.json ? statusJson() : status()
    case 'uninstall':
      return uninstall(values.yes ?? false)
    case 'identity':
      return (await import('./machine-identity.js')).identityCommand(console)
    case 'register': {
      const [{ registerMachine, cloudUrl }, { loadOrCreateMachineIdentity }, environment] = await Promise.all([
        import('./cloud-registration.js'),
        import('./machine-identity.js'),
        import('./environment.js'),
      ])
      // Reaching the cloud may need the user's proxy, which a command run over SSH (from Desktop) does not get.
      environment.applyDetectedEnvironment(environment.readDetectedEnvironment())
      environment.useEnvironmentProxy()
      return registerMachine({
        identity: loadOrCreateMachineIdentity(),
        cloudUrl: cloudUrl(values.cloud),
        name: values.name,
        replace: values.replace ?? false,
        io: { log: console.log, error: console.error, sleep },
      })
    }
    case 'connect':
      return (await import('./cli-direct.js')).connectCommand(
        { listen: values.listen, remove: values.remove, port: values.port },
        { log: console.log, error: console.error, sleep, running: () => runningServer() !== null },
      )
    case 'listen':
      return (await import('./cli-direct.js')).listenCommand(positionals.slice(1), { log: console.log, error: console.error })
    case 'env':
      return (await import('./cli-env.js')).envCommand(positionals.slice(1), { log: console.log, error: console.error })
    case 'service':
      return serviceCommand(positionals.slice(1))
    case undefined:
    case 'help':
      console.log(HELP)
      return 0
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`)
      return 1
  }
}

if (process.env.NODE_ENV !== 'test') {
  main(process.argv.slice(2)).then(
    (code) => {
      // A foreground server keeps the event loop alive; only set the code so it isn't cut short.
      process.exitCode = code
    },
    (error) => {
      console.error(error instanceof Error ? error.message : error)
      // Exit outright: a server that failed mid-setup still holds the lock and open watchers.
      process.exit(1)
    },
  )
}
