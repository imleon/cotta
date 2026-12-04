import type { AccountPreferences, AccountPreferencesResponse } from '@cotta/shared/cloud-protocol'

/** The machine on this Mac; SSH machines get ids of their own (`ssh-…`), direct ones `direct-…`. */
export const LOCAL_MACHINE_ID = 'local'
/** Where the page reaches a machine: the main process forwards `cotta://app/machines/<id>/…` with the client's session. */
export const MACHINE_PROXY_ORIGIN = 'cotta://app'
export const machinePrefix = (machineId: string) => `${MACHINE_PROXY_ORIGIN}/machines/${encodeURIComponent(machineId)}`

/**
 * Setting up and connecting to one machine's Cotta daemon, one step at a time. The page shows the step and offers its
 * action; everything that touches the system (or the SSH connection) happens in the main process.
 */
export type MachineState =
  | { phase: 'checking' }
  /** SSH: the host's key is not known yet. Connecting needs the user to confirm these fingerprints first. */
  | { phase: 'host_unknown'; fingerprints: string[] }
  /**
   * No daemon installed. `canInstall`: this app can install it (not in development). `command`: the line to run on
   * the machine to install it by hand (SSH machines).
   */
  | { phase: 'not_installed'; canInstall: boolean; command?: string }
  | { phase: 'installing' }
  /** The daemon runs an older release than this app's: it installs the app's and restarts on it (This Mac only). */
  | { phase: 'updating'; from: string; to: string }
  /** Installed but not answering; starting runs it as a login service. */
  | { phase: 'not_running' }
  | { phase: 'starting' }
  /** Running, not yet registered to the user's Cotta account. */
  | { phase: 'unregistered'; fingerprint: string }
  /** `cotta register` is waiting for the user to approve the code in the browser. */
  | { phase: 'registering'; fingerprint: string; userCode: string | null; verificationUrl: string | null }
  /**
   * Direct connection, not paired yet: the user runs `installCommand` (or `connectCommand`, when Cotta is installed) on
   * the machine; the app keeps trying `address` and pairs as soon as the machine listens with the code.
   */
  | { phase: 'awaiting_connect'; address: string; installCommand: string; connectCommand: string; codeExpiresAtMs: number }
  /** Pairing this app's key with the daemon (approved on the machine itself: locally, or over SSH). */
  | { phase: 'pairing' }
  | { phase: 'ready'; machine: { fingerprint: string; machineId: string | null; daemonUrl: string } }
  /** Was connected and lost the connection (SSH dropped); retried with backoff, nothing is resent meanwhile. */
  | { phase: 'reconnecting'; message: string; retryAtMs: number }
  /** `details`: what the machine said about it (service status, the daemon's last log lines). */
  | { phase: 'error'; message: string; details?: string }
  /**
   * On the user's Cotta account but not paired with this app (a new install, another Mac). `address`: where it accepts
   * direct connections (`host:port`), null when it has none; `online`: it sent a heartbeat recently.
   */
  | { phase: 'unpaired'; address: string | null; online: boolean }

export type MachineAction = 'retry' | 'trust_host' | 'install' | 'start' | 'register' | 'cancel_register' | 'new_code'

export type MachineSummary = {
  id: string
  /** `account`: on the user's Cotta account, not added to this app yet (see the `unpaired` phase). */
  kind: 'local' | 'ssh' | 'direct' | 'account'
  /** What the user calls it: "This Mac", the SSH destination; a direct machine's name (or its address until known). */
  label: string
  /** Direct machines: where this app reaches it now (`host:port`), which follows the machine when it moves. */
  address?: string
  state: MachineState
}

/** This app's sign-in to the user's Cotta account, used to follow direct machines to their new addresses. */
export type CloudAccountState = { status: 'signed_out'; error: string | null } | { status: 'signing_in' } | { status: 'signed_in'; githubLogin: string }

/** What the preload exposes to the page as `window.cottaDesktop`. */
export type CottaDesktopBridge = {
  machines(): Promise<MachineSummary[]>
  onMachines(listener: (machines: MachineSummary[]) => void): () => void
  machineAction(machineId: string, action: MachineAction): Promise<void>
  /** Adds an SSH machine by its destination (`~/.ssh/config` alias, `user@host`, or `ssh://user@host:port`). */
  addSshMachine(destination: string): Promise<{ id: string } | { error: string }>
  /** Adds a machine reached directly at `address` (`host` or `host:port`), for one this Mac cannot reach over SSH. */
  addDirectMachine(address: string): Promise<{ id: string } | { error: string }>
  removeMachine(machineId: string): Promise<void>
  cloudAccount(): Promise<CloudAccountState>
  onCloudAccount(listener: (state: CloudAccountState) => void): () => void
  /** Signs in through the browser; resolves when done (or cancelled with `cancelCloudSignIn`). */
  cloudSignIn(): Promise<void>
  cancelCloudSignIn(): Promise<void>
  cloudSignOut(): Promise<void>
  /** The account's preferences (defaults for new sessions); null when signed out or unreachable. */
  cloudPreferences(): Promise<AccountPreferencesResponse | null>
  saveCloudPreferences(preferences: AccountPreferences): Promise<AccountPreferencesResponse>
  /** The newest Cotta release, this app's or a later published one: what machines are offered in Settings. */
  machineVersion(fresh?: boolean): Promise<string>
  /** A newer Cotta app published with its dmg, to offer for download; null when this app is the newest. */
  newerApp(): Promise<{ version: string; url: string } | null>
  /** Opens an http(s) URL in the user's browser. */
  openExternal(url: string): Promise<void>
  /**
   * Opens a WebSocket to a machine (a terminal's), relayed by the main process, which holds the session. Data from the
   * machine arrives as text or bytes; the page sends text.
   */
  openMachineSocket(machineId: string, path: string, handlers: MachineSocketHandlers): MachineSocketControl
}

export type MachineSocketHandlers = {
  onOpen(): void
  onMessage(data: string | ArrayBuffer): void
  onClose(code: number, reason: string): void
}
export type MachineSocketControl = { send(data: string): void; close(): void }
