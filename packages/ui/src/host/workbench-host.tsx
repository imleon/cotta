import type { AccountPreferences, AccountPreferencesResponse } from '@cotta/shared/cloud-protocol'
import { createContext, type ReactNode, useContext } from 'react'
import { faviconHref, type TabStatus } from '../app/tab-status'

/** Where the workbench is: an app path such as `/` or `/s/<session>`, with its query, hash and the entry's state. */
export type HostLocation = { pathname: string; search: string; hash: string; state: unknown }

/**
 * The workbench's history. The browser's is the page URL; Desktop keeps its own in memory. Paths are the workbench's
 * own routes, not page addresses, so the same code runs in both.
 */
export type HostNavigation = {
  location(): HostLocation
  /** `url` is a path with optional `?query` and `#hash`. */
  push(url: string, state?: unknown): void
  replace(url: string, state?: unknown): void
  /** Called when the user moves through history (back/forward); not for `push` or `replace`. */
  onPop(listener: () => void): () => void
}

/**
 * What the shared UI asks of the app that hosts it. Components reach the page URL, the window title and other
 * host-owned surfaces only through this, so Web and Desktop can each provide their own.
 */
/** The app's sign-in to the user's Cotta account. */
export type CloudAccountState = { status: 'signed_out'; error: string | null } | { status: 'signing_in' } | { status: 'signed_in'; githubLogin: string }

/**
 * The user's Cotta account, where the host has one (Desktop): its sign-in, and the account's preferences — the
 * defaults for new sessions, which every machine of the account takes in place of its own.
 */
export type HostAccount = {
  state(): Promise<CloudAccountState>
  subscribe(listener: (state: CloudAccountState) => void): () => void
  signIn(): Promise<void>
  cancelSignIn(): Promise<void>
  signOut(): Promise<void>
  /** Null when signed out or the cloud cannot be reached. */
  preferences(): Promise<AccountPreferencesResponse | null>
  savePreferences(preferences: AccountPreferences): Promise<AccountPreferencesResponse>
}

export type WorkbenchHost = {
  navigation: HostNavigation
  /** The window title (the page title in a browser). */
  setTitle(title: string): void
  /** Status of the most urgent open session, for the window's icon (the favicon in a browser). */
  setStatusIcon(status: TabStatus | null): void
  /** Public page for a share token. */
  shareUrl(token: string): string
  /** Opens a share page once its token resolves; a rejected token rejects. */
  openShare(token: Promise<string>): Promise<void>
  /** The line under the logo in the sidebar; null shows none. */
  tagline: string | null
  /** Whether the tools area offers terminal tabs. */
  terminal: boolean
  /** The newest Cotta release (this app's, or a later one published), which machines are offered; absent where the host cannot update them. */
  machineVersion?: string
  /** Asks again for the newest release now (Settings opened), updating `machineVersion`. */
  checkMachineVersion?: () => void
  /** The user's Cotta account; absent where the host has none (the transitional web app). */
  account?: HostAccount
}

export function browserNavigation(): HostNavigation {
  return {
    location: () => ({ pathname: window.location.pathname, search: window.location.search, hash: window.location.hash, state: history.state }),
    push: (url, state = null) => history.pushState(state, '', url),
    replace: (url, state = null) => history.replaceState(state, '', url),
    onPop(listener) {
      window.addEventListener('popstate', listener)
      return () => window.removeEventListener('popstate', listener)
    },
  }
}

/** The page's own URL, title and favicon; share pages are served by the same origin. */
export function browserHost(options: { terminal?: boolean } = {}): WorkbenchHost {
  const shareUrl = (token: string) => `${window.location.origin}/share/${token}`
  return {
    navigation: browserNavigation(),
    setTitle(title) {
      document.title = title
    },
    setStatusIcon(status) {
      const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      if (icon) icon.href = faviconHref(status)
    },
    shareUrl,
    async openShare(token) {
      // Open the tab synchronously, before awaiting, so popup blockers treat it as part of the click.
      const tab = window.open('about:blank', '_blank')
      try {
        const url = shareUrl(await token)
        if (tab) tab.location.href = url
        else window.open(url, '_blank')
      } catch (error) {
        tab?.close()
        throw error
      }
    },
    tagline: 'Claude Code on Web',
    terminal: options.terminal ?? true,
  }
}

/** History kept in memory, for hosts without a page URL and for tests. */
export function memoryNavigation(initialUrl = '/'): HostNavigation & { back(): void; forward(): void } {
  const entries: HostLocation[] = [parseUrl(initialUrl, null)]
  let index = 0
  const listeners = new Set<() => void>()
  const go = (delta: number) => {
    const next = index + delta
    if (next < 0 || next >= entries.length) return
    index = next
    for (const listener of listeners) listener()
  }
  return {
    location: () => entries[index]!,
    push(url, state = null) {
      entries.splice(index + 1, entries.length, parseUrl(url, state))
      index = entries.length - 1
    },
    replace(url, state = null) {
      entries[index] = parseUrl(url, state)
    },
    onPop(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    back: () => go(-1),
    forward: () => go(1),
  }
}

function parseUrl(url: string, state: unknown): HostLocation {
  const parsed = new URL(url, 'http://workbench.invalid')
  return { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash, state }
}

let defaultHost: WorkbenchHost | null = null
const HostContext = createContext<WorkbenchHost | null>(null)

export function WorkbenchHostProvider({ host, children }: { host: WorkbenchHost; children: ReactNode }) {
  return <HostContext.Provider value={host}>{children}</HostContext.Provider>
}

/** The host provided above, or the browser page when none is (Web wires nothing; Desktop must provide its own). */
export function useWorkbenchHost(): WorkbenchHost {
  const host = useContext(HostContext)
  if (host) return host
  defaultHost ??= browserHost()
  return defaultHost
}
