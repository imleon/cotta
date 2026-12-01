import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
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
  lockFilePath,
  logFilePath,
  type PidRecord,
  pidFilePath,
  readPidRecord,
  releaseServerLock,
  serverUrl,
} from './cotta-home.js'

const HELP = `Usage: cotta <command> [options]

Commands:
  start [-f|--foreground] [--web-sign-in]          Start the server (background by default); --web-sign-in sets up
                                                   or changes the GitHub user who may open it in a browser
  stop                                             Stop the running server
  restart [--web-sign-in]                          Restart the server in the background
  status [--json]                                  Show whether the server is running (--json: for clients such as Desktop)
  identity                                         Show this machine's identity fingerprint
  clients list|approve|revoke                      Manage clients trusted to use this machine
  register [--cloud <url>] [--name <name>]         Register this machine to your Cotta cloud account
  connect --listen <address> [--pair <code>]       Let a Cotta app reach this machine directly (the app gives the command)
  listen [status|off]                              Show or stop direct connections
  env [detect|show]                                Detect the PATH the server runs tools with (from your login shell)
  service install|uninstall|status                 Run the server as your login service (LaunchAgent / systemd user unit)
  uninstall [-y|--yes]                             Stop, delete ~/.cotta, and remove the npm package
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
  console.error(record ? `Cotta is already running at ${serverUrl(record)} (pid ${record.pid}).` : 'Cotta is already running.')
  return 1
}

/** The running server's record, or null when no server holds the lock (the next lock holder clears a stale pidfile). */
function runningServer(): { record: PidRecord | null } | null {
  return isServerLocked() ? { record: readPidRecord() } : null
}

function responds(record: PidRecord): Promise<boolean> {
  return fetch(`${serverUrl(record)}/api/auth/session`, { signal: AbortSignal.timeout(3000) })
    .then((response) => response.ok)
    .catch(() => false)
}

async function startForeground(reconfigureGithub: boolean): Promise<number> {
  // runServer's lock is the single decision point; a pre-check here would only reintroduce a race.
  const { runServer } = await import('./index.js')
  if (await runServer({ reconfigureGithub })) return 0
  return reportAlreadyRunning(readPidRecord())
}

/**
 * First-run setup that needs the user's terminal (the daemon has none), done before handing the server to a
 * background process or a service. Holds the lock through setup so a concurrent start or server never migrates or
 * prompts alongside us; null when done, else the exit code.
 */
async function prepareFirstRun(reconfigureGithub: boolean): Promise<number | null> {
  if (!acquireServerLock()) return reportAlreadyRunning(readPidRecord())
  try {
    assertNoLegacyDatabase()
    const [{ createCottaDatabase }, { SqliteSettingsStore }, { ensureGithubConfig }] = await Promise.all([import('./database.js'), import('./settings-store.js'), import('./startup-config.js')])
    const db = createCottaDatabase()
    try {
      await ensureGithubConfig(new SqliteSettingsStore(db), { force: reconfigureGithub })
    } finally {
      db.close()
    }
  } finally {
    releaseServerLock()
  }
  return null
}

async function startBackground(reconfigureGithub: boolean): Promise<number> {
  // The daemon's own lock still rejects anyone who slips in between setup and spawn.
  const prepared = await prepareFirstRun(reconfigureGithub)
  if (prepared !== null) return prepared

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

  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (exitCode !== null) {
      console.error(`Cotta failed to start (exit ${exitCode}). Last log lines from ${logFilePath()}:`)
      console.error(logTail())
      return 1
    }
    const record = readPidRecord()
    if (record && record.pid === child.pid && (await responds(record))) {
      console.log(`Cotta started at ${serverUrl(record)} (pid ${record.pid}).`)
      console.log(`Logs: ${logFilePath()}`)
      return 0
    }
    await sleep(200)
  }
  console.error(`Cotta is still starting (pid ${child.pid}); check ${logFilePath()} or run \`cotta status\`.`)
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
      url: record && answering ? serverUrl(record) : null,
      pid: record?.pid ?? null,
      machine: { publicKey: identity.publicKey, fingerprint: identity.fingerprint, machineId: registration?.machineId ?? null, cloudUrl: registration?.cloudUrl ?? null },
      database: databasePath(),
      direct,
    }),
  )
  return 0
}

/** Direct connections, for `status --json`: where they listen and the certificate clients pin; null when off. */
async function directStatus(): Promise<{ address: string; url: string | null; certificateFingerprint: string; error: string | null } | null> {
  const [{ createCottaDatabase }, { SqliteSettingsStore }, listener] = await Promise.all([import('./database.js'), import('./settings-store.js'), import('./direct-listener.js')])
  const db = createCottaDatabase()
  try {
    const settings = new SqliteSettingsStore(db)
    const config = listener.readDirectConfig(settings)
    if (!config) return null
    const status = listener.readDirectStatus(settings)
    return { address: config.address, url: status?.url ?? null, certificateFingerprint: listener.loadOrCreateDirectCertificate().fingerprint, error: status?.error ?? null }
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
  console.log(`  URL:      ${serverUrl(record)}`)
  console.log(`  PID:      ${record.pid}`)
  console.log(`  Uptime:   ${Math.floor(uptimeMinutes / 60)}h ${uptimeMinutes % 60}m`)
  console.log(`  Database: ${databasePath()}`)
  console.log(`  Logs:     ${logFilePath()}`)
  return 0
}

/** True when this CLI runs from the npm global prefix, i.e. `npm uninstall -g cotta` removes it. */
export function isNpmGlobalInstall(entryPath: string, npmGlobalRoot: string | null): boolean {
  if (!npmGlobalRoot || !existsSync(npmGlobalRoot)) return false
  const rel = relative(realpathSync(npmGlobalRoot), realpathSync(entryPath))
  return !rel.startsWith('..') && rel.split(/[\\/]/)[0] === 'cotta'
}

function npmGlobalRoot(): string | null {
  const result = spawnSync('npm', ['root', '-g'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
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
    console.log(`This stops Cotta, removes its service, deletes ${home} (database, auth sessions, share assets, logs, installed versions), and removes the package.`)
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
  const globalInstall = isNpmGlobalInstall(fileURLToPath(import.meta.url), npmGlobalRoot())
  ;(await import('./service.js')).uninstallService({ log: console.log, error: console.error })
  rmSync(home, { recursive: true, force: true })
  console.log(`Deleted ${home}.`)

  if (process.env.COTTA_INSTALL_ROOT) {
    // install.sh put the install under ~/.cotta (now gone) and linked it from ~/.local/bin.
    const link = join(homedir(), '.local', 'bin', 'cotta')
    if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(link, { force: true })
    console.log(`Removed ${link}.`)
    return 0
  }
  if (!globalInstall) {
    console.log('No npm global install of cotta detected; remove the package with the package manager you installed it with.')
    return 0
  }
  return spawnSync('npm', ['uninstall', '-g', 'cotta'], { stdio: 'inherit' }).status ?? 1
}

/** The command a service runs: the install's launcher when there is one (it survives upgrades), else this CLI. */
function serviceStartCommand(): string[] | null {
  const entry = fileURLToPath(import.meta.url)
  if (entry.endsWith('.ts')) return null
  const installRoot = process.env.COTTA_INSTALL_ROOT
  if (installRoot) return [join(installRoot, 'bin', 'cotta'), 'start', '--foreground']
  return [process.execPath, '--disable-warning=ExperimentalWarning', entry, 'start', '--foreground']
}

async function serviceCommand(args: string[], reconfigureGithub: boolean): Promise<number> {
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
    console.error('Install a built Cotta (install.sh or npm) to run it as a service; a source checkout is started with `npm run dev`.')
    return 1
  }
  // The service starts its own server; one started by `cotta start` would hold the lock and make it fail.
  if (runningServer() && (await stop()) !== 0) return 1
  const prepared = await prepareFirstRun(reconfigureGithub)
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
      'web-sign-in': { type: 'boolean' },
      // The earlier name of --web-sign-in.
      'reconfigure-github': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      all: { type: 'boolean', short: 'a' },
      cloud: { type: 'string' },
      name: { type: 'string' },
      listen: { type: 'string' },
      pair: { type: 'string' },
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
  const reconfigureGithub = Boolean(values['web-sign-in'] || values['reconfigure-github'])
  switch (command) {
    case 'start':
      return values.foreground ? startForeground(reconfigureGithub) : startBackground(reconfigureGithub)
    case 'stop':
      return stop()
    case 'restart':
      return (await stop()) === 0 ? startBackground(reconfigureGithub) : 1
    case 'status':
      return values.json ? statusJson() : status()
    case 'uninstall':
      return uninstall(values.yes ?? false)
    case 'identity':
      return (await import('./cli-clients.js')).identityCommand(console)
    case 'register': {
      const [{ registerMachine, cloudUrl }, { loadOrCreateMachineIdentity }, environment] = await Promise.all([
        import('./cloud-registration.js'),
        import('./machine-identity.js'),
        import('./environment.js'),
      ])
      // Reaching the cloud may need the user's proxy, which a command run over SSH (from Desktop) does not get.
      environment.applyDetectedEnvironment(environment.readDetectedEnvironment())
      environment.useEnvironmentProxy()
      return registerMachine({ identity: loadOrCreateMachineIdentity(), cloudUrl: cloudUrl(values.cloud), name: values.name, io: { log: console.log, error: console.error, sleep } })
    }
    case 'connect':
      return (await import('./cli-direct.js')).connectCommand(
        { listen: values.listen, pair: values.pair, port: values.port },
        { log: console.log, error: console.error, sleep, running: () => runningServer() !== null },
      )
    case 'listen':
      return (await import('./cli-direct.js')).listenCommand(positionals.slice(1), { log: console.log, error: console.error })
    case 'env':
      return (await import('./cli-env.js')).envCommand(positionals.slice(1), { log: console.log, error: console.error })
    case 'service':
      return serviceCommand(positionals.slice(1), reconfigureGithub)
    case 'clients':
      return (await import('./cli-clients.js')).clientsCommand(positionals.slice(1), { yes: values.yes ?? false, all: values.all ?? false }, { log: console.log, error: console.error, confirm })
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
