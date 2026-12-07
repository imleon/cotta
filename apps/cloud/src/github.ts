import { compareVersions } from '@cotta/shared/cloud-protocol'

// Cotta's own GitHub OAuth App (identity only, no scopes) — the same app the daemon's device-flow login uses.
// A deployment may name its own app (GITHUB_CLIENT_ID); browser sign-in also needs that app's secret.
export const GITHUB_CLIENT_ID = 'Ov23liMLUPsdQ154njI3'

export type GitHubDeviceCode = { deviceCode: string; userCode: string; verificationUri: string; expiresInS: number; intervalS: number }
export type GitHubTokenPoll = { status: 'approved'; accessToken: string } | { status: 'pending' } | { status: 'slow_down'; intervalS: number } | { status: 'expired' } | { status: 'denied' }
export type GitHubUser = { id: number; login: string }

/** The GitHub calls the logins need; injected so tests never reach GitHub. */
export type GitHubClient = {
  startDeviceFlow(): Promise<GitHubDeviceCode>
  pollToken(deviceCode: string): Promise<GitHubTokenPoll>
  user(accessToken: string): Promise<GitHubUser>
  /** Browser sign-in (OAuth web flow); absent without a client secret. */
  web?: {
    authorizeUrl(input: { redirectUri: string; state: string }): string
    /** The access token for an authorization code, or null when GitHub refuses the code. */
    exchangeCode(input: { code: string; redirectUri: string }): Promise<string | null>
  }
}

export class GitHubError extends Error {}

export function createGitHubClient(options: { clientId?: string; clientSecret?: string; fetch?: typeof fetch } = {}): GitHubClient {
  const fetchImpl = options.fetch ?? fetch
  const clientId = options.clientId || GITHUB_CLIENT_ID
  async function form(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'cotta-cloud' },
      body: new URLSearchParams(body),
    })
    if (!response.ok) throw new GitHubError(`GitHub ${new URL(url).pathname} failed: ${response.status}`)
    return (await response.json()) as Record<string, unknown>
  }

  const clientSecret = options.clientSecret
  return {
    ...(clientSecret
      ? {
          web: {
            authorizeUrl({ redirectUri, state }) {
              const url = new URL('https://github.com/login/oauth/authorize')
              url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, scope: '', allow_signup: 'true' }).toString()
              return url.toString()
            },
            async exchangeCode({ code, redirectUri }) {
              const body = await form('https://github.com/login/oauth/access_token', { client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri })
              return typeof body.access_token === 'string' ? body.access_token : null
            },
          },
        }
      : {}),
    async startDeviceFlow() {
      const body = await form('https://github.com/login/device/code', { client_id: clientId, scope: '' })
      if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || typeof body.verification_uri !== 'string') throw new GitHubError('Unexpected device code response')
      return {
        deviceCode: body.device_code,
        userCode: body.user_code,
        verificationUri: body.verification_uri,
        expiresInS: Number(body.expires_in) || 900,
        intervalS: Number(body.interval) || 5,
      }
    },
    async pollToken(deviceCode) {
      const body = await form('https://github.com/login/oauth/access_token', { client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
      if (typeof body.access_token === 'string') return { status: 'approved', accessToken: body.access_token }
      switch (body.error) {
        case 'authorization_pending':
          return { status: 'pending' }
        case 'slow_down':
          return { status: 'slow_down', intervalS: Number(body.interval) || 10 }
        case 'expired_token':
          return { status: 'expired' }
        case 'access_denied':
          return { status: 'denied' }
        default:
          throw new GitHubError(`GitHub token poll failed: ${String(body.error)}`)
      }
    },
    async user(accessToken) {
      const response = await fetchImpl('https://api.github.com/user', {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${accessToken}`, 'User-Agent': 'cotta-cloud' },
      })
      if (!response.ok) throw new GitHubError(`GitHub user lookup failed: ${response.status}`)
      const body = (await response.json()) as { id?: unknown; login?: unknown }
      if (typeof body.id !== 'number' || typeof body.login !== 'string') throw new GitHubError('Unexpected GitHub user response')
      return { id: body.id, login: body.login }
    },
  }
}

/** With a token GitHub allows 5,000 calls an hour; anonymous calls share 60 an hour with everyone on Cloudflare's IPs. */
const RELEASE_FOUND_TTL_MS = { token: 60 * 1000, anonymous: 10 * 60 * 1000 }
const RELEASE_FAILED_TTL_MS = { token: 60 * 1000, anonymous: 5 * 60 * 1000 }

/**
 * The newest Cotta release on GitHub (pre-releases included, drafts not), without the `v`; null when GitHub cannot be
 * reached. Same rule as Desktop's machine version. Kept per Worker isolate for a minute with a GitHub token (a new
 * release shows within a minute or so), ten minutes without one (five after a failure), so anonymous calls stay few.
 */
export function latestReleaseLookup(repository: string, options: { fetch?: typeof fetch; now?: () => number; token?: string } = {}): () => Promise<string | null> {
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const ttl = options.token ? 'token' : 'anonymous'
  let cached: { version: string | null; until: number } | null = null
  return async () => {
    if (cached && now() < cached.until) return cached.version
    let version: string | null = null
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${repository}/releases?per_page=20`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'cotta-cloud', ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) },
        signal: AbortSignal.timeout(5_000),
      })
      const releases = response.ok ? ((await response.json()) as unknown) : null
      for (const release of Array.isArray(releases) ? (releases as { tag_name?: unknown; draft?: unknown }[]) : []) {
        const match = typeof release?.tag_name === 'string' && release.draft !== true ? /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(release.tag_name) : null
        if (match?.[1] && (!version || compareVersions(match[1], version) > 0)) version = match[1]
      }
    } catch {
      version = null
    }
    cached = { version, until: now() + (version ? RELEASE_FOUND_TTL_MS[ttl] : RELEASE_FAILED_TTL_MS[ttl]) }
    return version
  }
}
