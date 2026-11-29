import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { extname, join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, net, protocol, safeStorage, shell } from 'electron'
import type { MachineAction } from '../shared/machines.js'
import { type ClientIdentity, developmentSecretBox, loadOrCreateClientIdentity } from './client-identity.js'
import { createDaemonCli, MachineConnection } from './machine-connection.js'
import { MachineDirectory } from './machine-directory.js'
import { createMachineProxy } from './machine-proxy.js'

// The page and the machines it talks to share one privileged origin, cotta://app: the page's files, and
// /machines/<id>/… forwarded to that machine by the proxy.
protocol.registerSchemesAsPrivileged([{ scheme: 'cotta', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }])

// The installed app and a development checkout keep separate data (client key, known machines): they usually talk
// to different daemons, and the installed one must not inherit a development daemon's identity.
app.setName('Cotta')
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

/** The daemon build shipped inside the app, installed with its install.sh. */
function bundledDaemon(): { installer: string; archive: string } | null {
  if (!app.isPackaged) return null
  const dir = join(process.resourcesPath, 'daemon')
  const archive = existsSync(dir) ? readdirSync(dir).find((file) => file.endsWith('.tar.gz')) : undefined
  return archive ? { installer: join(dir, 'install.sh'), archive: join(dir, archive) } : null
}

/** The daemon release this app goes with: the bundled build's version, or this checkout's while developing. */
function daemonVersion(): string {
  const bundledVersion = bundledDaemon()?.archive.match(/cotta-(.+)-(darwin|linux)-[^-]+\.tar\.gz$/)?.[1]
  if (bundledVersion) return bundledVersion
  return (JSON.parse(readFileSync(join(app.getAppPath(), '../daemon/package.json'), 'utf8')) as { version: string }).version
}

let identity: Promise<ClientIdentity> | null = null
const clientIdentity = () => {
  if (!app.isPackaged) console.warn('[desktop] development build: the client key is stored unencrypted in client-key.dev.pem')
  identity ??= app.isPackaged
    ? loadOrCreateClientIdentity(join(app.getPath('userData'), 'client-key.bin'), {
        isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
        encrypt: (plain) => safeStorage.encryptStringAsync(plain),
        decrypt: async (sealed) => (await safeStorage.decryptStringAsync(sealed)).result,
      })
    : loadOrCreateClientIdentity(join(app.getPath('userData'), 'client-key.dev.pem'), developmentSecretBox)
  // A failure (Keychain refused) is not cached, so Retry asks again.
  identity.catch(() => {
    identity = null
  })
  return identity
}

const cli = createDaemonCli(daemonCommand())
const bundled = bundledDaemon()
const openExternal = (url: string) => void shell.openExternal(url)
const localMachine = new MachineConnection({
  cli,
  identity: clientIdentity,
  label: 'This Mac',
  registerName: hostname(),
  knownMachineFile: join(app.getPath('userData'), 'machines', 'local.json'),
  // A development checkout is not installable as a service; it runs in the background instead.
  startArgs: app.isPackaged || process.env.COTTA_DESKTOP_CLI ? ['service', 'install'] : ['start'],
  install: bundled ? () => createDaemonCli('/bin/sh').run([bundled.installer, '--archive', bundled.archive, '--no-service']) : undefined,
  openExternal,
})
const machines = new MachineDirectory({ dataDir: app.getPath('userData'), daemonVersion: daemonVersion(), local: localMachine, shared: { identity: clientIdentity, openExternal } })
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
  protocol.handle('cotta', handleAppRequest)
  ipcMain.handle('machines:list', () => machines.list())
  ipcMain.handle('machines:action', (_event, id: string, action: MachineAction) => machines.get(String(id))?.act(action))
  ipcMain.handle('machines:add-ssh', (_event, destination: string) => machines.addSsh(String(destination)))
  ipcMain.handle('machines:remove', (_event, id: string) => machines.remove(String(id)))
  ipcMain.handle('open-external', (_event, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return shell.openExternal(url)
  })
  machines.subscribe((list) => {
    if (!app.isPackaged) console.log('[machines]', JSON.stringify(list.map((machine) => [machine.id, machine.state])))
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('machines:changed', list)
  })
  createWindow()
  machines.refreshAll()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Closing the window leaves the daemons and their running turns alone (separate services); SSH tunnels end with the app.
app.on('will-quit', () => machines.closeAll())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
