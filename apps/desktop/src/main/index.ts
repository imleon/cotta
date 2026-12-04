import { existsSync, readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { extname, join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { accountPreferencesSchema } from '@cotta/shared/cloud-protocol'
import { app, BrowserWindow, ipcMain, net, protocol, safeStorage, shell } from 'electron'
import type { MachineAction } from '../shared/machines.js'
import { type ClientIdentity, developmentSecretBox, loadOrCreateClientIdentity, type SecretBox } from './client-identity.js'
import { CloudAccount, DEFAULT_CLOUD_URL } from './cloud-account.js'
import { latestRelease, newerApp, newestVersion } from './latest-release.js'
import { createDaemonCli, MachineConnection } from './machine-connection.js'
import { MachineDirectory } from './machine-directory.js'
import { createMachineProxy } from './machine-proxy.js'
import { relayMachineSocket } from './machine-socket.js'
import { DIAGNOSE_COMMAND, installCommand } from './ssh.js'

// The page and the machines it talks to share one privileged origin, cotta://app: the page's files, and
// /machines/<id>/… forwarded to that machine by the proxy.
protocol.registerSchemesAsPrivileged([{ scheme: 'cotta', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])

// The installed app and a development checkout keep separate data (client key, known machines): they usually talk
// to different daemons, and the installed one must not inherit a development daemon's identity.
// A development build calls itself Cotta Dev (menus, Dock badge) so it is not mistaken for the installed app.
app.setName(app.isPackaged ? 'Cotta' : 'Cotta Dev')
app.setPath('userData', join(app.getPath('appData'), app.isPackaged ? 'Cotta' : 'Cotta Dev'))

const devServerUrl = process.env.ELECTRON_RENDERER_URL
// Development: COTTA_DESKTOP_DEBUG_PORT exposes the page over the DevTools protocol for inspection.
if (!app.isPackaged && process.env.COTTA_DESKTOP_DEBUG_PORT) app.commandLine.appendSwitch('remote-debugging-port', process.env.COTTA_DESKTOP_DEBUG_PORT)
const rendererRoot = join(import.meta.dirname, '../renderer')

/** The daemon's `cotta` command: an installed one, or this checkout's dev daemon while developing. */
function daemonCommand(): string {
  if (process.env.COTTA_DESKTOP_CLI) return process.env.COTTA_DESKTOP_CLI
  if (!app.isPackaged) return join(app.getAppPath(), 'scripts/dev-daemon-cli.sh')
  return join(homedir(), '.cotta/current/bin/cotta')
}

/**
 * The daemon release this app goes with (they are released together with one version), installed from GitHub
 * Releases on this Mac and over SSH; a development checkout uses its daemon's version.
 */
function daemonVersion(): string {
  if (app.isPackaged) return app.getVersion()
  return (JSON.parse(readFileSync(join(app.getAppPath(), '../daemon/package.json'), 'utf8')) as { version: string }).version
}

/** The newest Cotta on GitHub Releases (through the system proxy, like the app's other requests). */
const latestCotta = latestRelease('imleon/cotta', (url, init) => net.fetch(url, init))

let identity: Promise<ClientIdentity> | null = null
const clientIdentity = () => {
  if (!app.isPackaged) console.warn('[desktop] development build: the client key is stored unencrypted in client-key.dev.pem')
  identity ??= app.isPackaged
    ? loadOrCreateClientIdentity(join(app.getPath('userData'), 'client-key.bin'), secretBox)
    : loadOrCreateClientIdentity(join(app.getPath('userData'), 'client-key.dev.pem'), secretBox)
  // A failure (Keychain refused) is not cached, so Retry asks again.
  identity.catch(() => {
    identity = null
  })
  return identity
}

/** The Keychain in the app; a plain 0600 file in development (see `developmentSecretBox`). */
const secretBox: SecretBox = app.isPackaged
  ? {
      isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptStringAsync(plain),
      decrypt: async (sealed) => (await safeStorage.decryptStringAsync(sealed)).result,
    }
  : developmentSecretBox

const cli = createDaemonCli(daemonCommand())
const openExternal = (url: string) => void shell.openExternal(url)
const localMachine = new MachineConnection({
  cli,
  identity: clientIdentity,
  label: 'This Mac',
  registerName: hostname(),
  knownMachineFile: join(app.getPath('userData'), 'machines', 'local.json'),
  // A development checkout is not installable as a service; it runs in the background instead.
  startArgs: app.isPackaged || process.env.COTTA_DESKTOP_CLI ? ['service', 'install'] : ['start'],
  // A development checkout runs its own daemon; only the app installs a release, and keeps it at its own version.
  install: app.isPackaged ? () => createDaemonCli('/bin/sh').run(['-c', installCommand(daemonVersion(), { service: false })]) : undefined,
  followVersion: app.isPackaged && !process.env.COTTA_DESKTOP_CLI ? daemonVersion() : undefined,
  openExternal,
  diagnose: async () => {
    const result = await createDaemonCli('/bin/sh').run(['-c', DIAGNOSE_COMMAND])
    return `${result.stdout}${result.stderr}`.trim()
  },
})
const cloudAccount = new CloudAccount({
  cloudUrl: (!app.isPackaged && process.env.COTTA_CLOUD_URL) || DEFAULT_CLOUD_URL,
  file: join(app.getPath('userData'), app.isPackaged ? 'cloud-session.bin' : 'cloud-session.dev.json'),
  box: secretBox,
  openExternal,
  clientName: `Cotta Desktop on ${hostname()}`,
})
const machines = new MachineDirectory({
  dataDir: app.getPath('userData'),
  daemonVersion: daemonVersion(),
  local: localMachine,
  shared: { identity: clientIdentity, openExternal },
  cloudMachines: () => cloudAccount.machines(),
})
/** Names and addresses from the account: at start, after signing in, and every few minutes. */
const CLOUD_SYNC_INTERVAL_MS = 5 * 60 * 1000
const forwardToMachine = createMachineProxy((id) => machines.get(id))

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
}

/** In development the page comes from the Vite dev server, a different origin, which may call cotta://app. */
function withDevCors(response: Response): Response {
  if (!devServerUrl) return response
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', new URL(devServerUrl).origin)
  headers.set('Access-Control-Allow-Headers', 'Content-Type')
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

async function handleAppRequest(request: Request): Promise<Response> {
  const url = new URL(request.url)
  if (url.host !== 'app') return new Response('Not found', { status: 404 })
  if (request.method === 'OPTIONS') return withDevCors(new Response(null, { status: 204 }))
  const forwarded = await forwardToMachine(request)
  if (forwarded) return withDevCors(forwarded)
  // The page's own files; every other path is the single-page app.
  const file = normalize(join(rendererRoot, decodeURIComponent(url.pathname)))
  const inside = file.startsWith(rendererRoot + sep) && existsSync(file) && extname(file)
  const target = inside ? file : join(rendererRoot, 'index.html')
  const response = await net.fetch(pathToFileURL(target).toString())
  return new Response(response.body, { status: 200, headers: { 'Content-Type': CONTENT_TYPES[extname(target)] ?? 'application/octet-stream' } })
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    titleBarStyle: 'hiddenInset',
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  // Links leave the app for the browser; the window itself only ever shows the app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('cotta://app/') && !(devServerUrl && url.startsWith(devServerUrl))) event.preventDefault()
  })
  void window.loadURL(devServerUrl ?? 'cotta://app/')
}

app.whenReady().then(() => {
  if (!app.isPackaged) app.dock?.setBadge('DEV')
  protocol.handle('cotta', handleAppRequest)
  ipcMain.handle('machines:list', () => machines.list())
  ipcMain.handle('machines:action', (_event, id: string, action: MachineAction) => machines.get(String(id))?.act(action))
  ipcMain.handle('machines:add-ssh', (_event, destination: string) => machines.addSsh(String(destination)))
  ipcMain.handle('machines:add-direct', (_event, address: string) => machines.addDirect(String(address)))
  ipcMain.handle('machines:remove', (_event, id: string) => machines.remove(String(id)))
  // A terminal's WebSocket, relayed over the MessagePort the page sends with the request.
  ipcMain.on('machines:socket', (event, request: { machineId?: unknown; path?: unknown }) => {
    const port = event.ports[0]
    if (!port) return
    void relayMachineSocket(machines.get(String(request?.machineId)), String(request?.path), port)
  })
  ipcMain.handle('open-external', (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url)
  })
  // What machines are offered in Settings: this app's release, or a later one published since.
  ipcMain.handle('app:machine-version', async (_event, fresh: unknown) => newestVersion(daemonVersion(), (await latestCotta({ fresh: fresh === true }))?.machine))
  // A newer app to download (its dmg published); a development build is never offered one.
  ipcMain.handle('app:newer-app', async () => (app.isPackaged ? newerApp(app.getVersion(), await latestCotta()) : null))
  ipcMain.handle('cloud:state', () => cloudAccount.state())
  ipcMain.handle('cloud:sign-in', async () => {
    await cloudAccount.signIn()
    await machines.syncFromCloud()
  })
  ipcMain.handle('cloud:cancel-sign-in', () => cloudAccount.cancelSignIn())
  ipcMain.handle('cloud:sign-out', () => cloudAccount.signOut())
  ipcMain.handle('cloud:preferences', () => cloudAccount.preferences())
  ipcMain.handle('cloud:save-preferences', (_event, preferences: unknown) => cloudAccount.savePreferences(accountPreferencesSchema.parse(preferences)))
  cloudAccount.subscribe((state) => {
    if (state.status === 'signed_out') machines.forgetAccount()
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('cloud:changed', state)
  })
  machines.subscribe((list) => {
    if (!app.isPackaged) console.log('[machines]', JSON.stringify(list.map((machine) => [machine.id, machine.state])))
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('machines:changed', list)
  })
  createWindow()
  machines.refreshAll()
  void machines.syncFromCloud()
  setInterval(() => void machines.syncFromCloud(), CLOUD_SYNC_INTERVAL_MS).unref()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Closing the window leaves the daemons and their running turns alone (separate services); SSH tunnels end with the app.
app.on('will-quit', () => machines.closeAll())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
