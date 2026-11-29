/** Where the page reaches the local machine: the main process forwards these requests with the client's session. */
export const LOCAL_MACHINE_ID = 'local'
export const MACHINE_PROXY_ORIGIN = 'cotta://app'
export const localMachinePrefix = `${MACHINE_PROXY_ORIGIN}/machines/${LOCAL_MACHINE_ID}`

/**
 * Setting up and connecting to the Cotta daemon on this Mac, one step at a time. The page shows the step and offers
 * its action; everything that touches the system happens in the main process.
 */
export type LocalMachineState =
  | { phase: 'checking' }
  /** No daemon installed (and none bundled to install, in development). */
  | { phase: 'not_installed'; canInstall: boolean }
  | { phase: 'installing' }
  /** Installed but not answering; starting runs it as a login service. */
  | { phase: 'not_running' }
  | { phase: 'starting' }
  /** Running, not yet registered to the user's Cotta account. */
  | { phase: 'unregistered'; fingerprint: string }
  /** `cotta register` is waiting for the user to approve the code in the browser. */
  | { phase: 'registering'; fingerprint: string; userCode: string | null; verificationUrl: string | null }
  /** Pairing this app's key with the daemon (approved locally, the trusted path). */
  | { phase: 'pairing' }
  | { phase: 'ready'; machine: { fingerprint: string; machineId: string | null; daemonUrl: string } }
  | { phase: 'error'; message: string }

export type LocalMachineAction = 'retry' | 'install' | 'start' | 'register' | 'cancel_register'

/** What the preload exposes to the page as `window.cottaDesktop`. */
export type CottaDesktopBridge = {
  localMachineState(): Promise<LocalMachineState>
  onLocalMachineState(listener: (state: LocalMachineState) => void): () => void
  localMachineAction(action: LocalMachineAction): Promise<void>
  /** Opens an http(s) URL in the user's browser. */
  openExternal(url: string): Promise<void>
}
