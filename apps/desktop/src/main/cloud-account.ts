import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname } from 'node:path'
import {
  type AccountPreferences,
  type AccountPreferencesResponse,
  APP_LOGIN_CALLBACK_PATH,
  accountPreferencesResponseSchema,
  appLoginExchangeResponseSchema,
  type CloudMachine,
  cloudMachineSchema,
} from '@cotta/shared/cloud-protocol'
import { z } from 'zod'
import type { CloudAccountState } from '../shared/machines.js'
import type { SecretBox } from './client-identity.js'

/** The deployed Cotta cloud; COTTA_CLOUD_URL points a development build elsewhere (`wrangler dev`). */
export const DEFAULT_CLOUD_URL = 'https://cotta-cloud.lostleon.workers.dev'

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const storedSchema = z.object({ token: z.string(), githubLogin: z.string() })

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px -apple-system,system-ui,sans-serif;margin:4rem auto;max-width:28rem;color:#333"><h1 style="font-size:1.3rem">${title}</h1><p>${text}</p></body>`

export type CloudAccountOptions = {
  cloudUrl: string
  /** Where the token is kept, sealed by `box`. */
  file: string
  box: SecretBox
  openExternal: (url: string) => void
  /** Shown on the web, where the user can revoke this app. */
  clientName: string
  fetch?: typeof fetch
  loginTimeoutMs?: number
}

/**
 * This app's sign-in to the user's Cotta account (stage 5): only to read the machine directory, so machines reached
 * directly can follow their address. The cloud can tell an address, never grant access — every connection still checks
 * its pinned certificate. Sign-in goes through the system browser and back to a one-off loopback port (PKCE).
 */
export class CloudAccount {
  private stored: z.infer<typeof storedSchema> | null | undefined
  private signingIn: { cancel(): void } | null = null
  private error: string | null = null
  private readonly listeners = new Set<(state: CloudAccountState) => void>()
  private readonly fetch: typeof fetch

  constructor(private readonly options: CloudAccountOptions) {
    this.fetch = options.fetch ?? fetch
  }

  private async load(): Promise<z.infer<typeof storedSchema> | null> {
    if (this.stored !== undefined) return this.stored
    try {
      this.stored = existsSync(this.options.file) ? storedSchema.parse(JSON.parse(await this.options.box.decrypt(readFileSync(this.options.file)))) : null
    } catch {
      this.stored = null
    }
    return this.stored
  }

  private async persist(value: z.infer<typeof storedSchema> | null): Promise<void> {
    this.stored = value
    if (!value) {
      rmSync(this.options.file, { force: true })
      return
    }
    mkdirSync(dirname(this.options.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.options.file}.tmp`
    writeFileSync(temporary, await this.options.box.encrypt(JSON.stringify(value)), { mode: 0o600 })
    renameSync(temporary, this.options.file)
  }

  async state(): Promise<CloudAccountState> {
    const stored = await this.load()
    if (stored) return { status: 'signed_in', githubLogin: stored.githubLogin }
    if (this.signingIn) return { status: 'signing_in' }
    return { status: 'signed_out', error: this.error }
  }

  subscribe(listener: (state: CloudAccountState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private async emit(): Promise<void> {
    const state = await this.state()
    for (const listener of this.listeners) listener(state)
  }

  /** Opens the browser to sign in and waits for it to come back; resolves once signed in, failed or cancelled. */
  async signIn(): Promise<void> {
    if (this.signingIn) return
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    this.error = null
    let finish: (result: { code: string } | { error: string }) => void = () => {}
    const result = new Promise<{ code: string } | { error: string }>((resolve) => {
      finish = resolve
    })
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      // Only the callback for this sign-in; anything else on the port is ignored.
      if (url.pathname !== APP_LOGIN_CALLBACK_PATH || url.searchParams.get('state') !== state) {
        response.writeHead(404).end()
        return
      }
      const code = url.searchParams.get('code')
      const ok = Boolean(code)
      response.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(ok ? page('Signed in to Cotta', 'You can close this tab and return to Cotta.') : page('Sign-in did not finish', 'Return to Cotta and try again.'))
      finish(code ? { code } : { error: url.searchParams.get('error') ?? 'failed' })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const timer = setTimeout(() => finish({ error: 'timed_out' }), this.options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS)
    this.signingIn = { cancel: () => finish({ error: 'cancelled' }) }
    void this.emit()
    try {
      const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}${APP_LOGIN_CALLBACK_PATH}`
      const login = new URL('/v1/auth/github/login', this.options.cloudUrl)
      login.search = new URLSearchParams({ client: 'app', redirect, state, challenge }).toString()
      this.options.openExternal(login.toString())
      const outcome = await result
      if ('error' in outcome) {
        this.error = outcome.error === 'cancelled' ? null : outcome.error === 'denied' ? 'Sign-in was cancelled in the browser.' : `Sign-in did not finish (${outcome.error}).`
        return
      }
      const response = await this.fetch(new URL('/v1/auth/app/exchange', this.options.cloudUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: outcome.code, codeVerifier: verifier, name: this.options.clientName }),
        signal: AbortSignal.timeout(15_000),
      })
      const parsed = appLoginExchangeResponseSchema.safeParse(await response.json().catch(() => null))
      if (!response.ok || !parsed.success) {
        this.error = `The Cotta cloud refused the sign-in (${response.status}).`
        return
      }
      await this.persist({ token: parsed.data.token, githubLogin: parsed.data.account.githubLogin })
    } catch (error) {
      this.error = `Could not reach the Cotta cloud: ${error instanceof Error ? error.message : String(error)}`
    } finally {
      clearTimeout(timer)
      server.close()
      this.signingIn = null
      void this.emit()
    }
  }

  cancelSignIn(): void {
    this.signingIn?.cancel()
  }

  /** Signs this app out here and in the cloud (which forgets its token). */
  async signOut(): Promise<void> {
    const stored = await this.load()
    await this.persist(null)
    void this.emit()
    if (stored)
      await this.fetch(new URL('/v1/auth/logout', this.options.cloudUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${stored.token}`, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {})
  }

  /** A signed-in call to the cloud; null when signed out. A revoked or expired token signs this app out. */
  private async request(path: string, init: RequestInit = {}): Promise<Response | null> {
    const stored = await this.load()
    if (!stored) return null
    const response = await this.fetch(new URL(path, this.options.cloudUrl), {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${stored.token}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 401) {
      await this.persist(null)
      this.error = 'Signed out: this app’s access was revoked or expired.'
      void this.emit()
      return null
    }
    return response
  }

  /** The account's machines; null when signed out or the cloud cannot be reached. */
  async machines(): Promise<CloudMachine[] | null> {
    try {
      const response = await this.request('/v1/machines')
      if (!response?.ok) return null
      const parsed = z.object({ machines: z.array(cloudMachineSchema) }).safeParse(await response.json())
      return parsed.success ? parsed.data.machines : null
    } catch {
      return null
    }
  }

  /** The account's preferences; null when signed out or the cloud cannot be reached. */
  async preferences(): Promise<AccountPreferencesResponse | null> {
    try {
      const response = await this.request('/v1/account/preferences')
      if (!response?.ok) return null
      const parsed = accountPreferencesResponseSchema.safeParse(await response.json())
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  async savePreferences(preferences: AccountPreferences): Promise<AccountPreferencesResponse> {
    const response = await this.request('/v1/account/preferences', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preferences }) })
    if (!response) throw new Error('Sign in to your Cotta account to save these.')
    if (!response.ok) throw new Error(`Saving to your Cotta account failed (${response.status}).`)
    return accountPreferencesResponseSchema.parse(await response.json())
  }
}
