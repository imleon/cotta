import { createCloudApp, type Database } from './app.js'
import { createGitHubClient, latestReleaseLookup } from './github.js'
import { createGrantSigner, type GrantSigner } from './grants.js'

type WorkerEnv = {
  DB: D1Database
  ASSETS: Fetcher
  /** The deployment's GitHub OAuth App (defaults to Cotta's own); browser sign-in needs its secret too. */
  GITHUB_CLIENT_ID?: string
  /** Secret (`wrangler secret put GITHUB_CLIENT_SECRET`); without it only the device-code login is offered. */
  GITHUB_CLIENT_SECRET?: string
  /** Secret: the grant-signing keys (`npm run grant-key`); without it no access grants are issued. */
  ACCESS_GRANT_KEYS?: string
  /**
   * Secret: a GitHub token that can read public repositories, only for finding the newest release (`wrangler secret put
   * GITHUB_TOKEN`); with it a release shows within a minute, without it within ten.
   */
  GITHUB_TOKEN?: string
}

// Parsed once per isolate: the secret doesn't change while an isolate lives.
let grantSigner: Promise<GrantSigner | null> | undefined
let latestCottaRelease: (() => Promise<string | null>) | undefined

export default {
  async fetch(request: Request, env: WorkerEnv, context: ExecutionContext): Promise<Response> {
    // Static pages (the interim activation page) are served by the assets binding before the Worker runs; everything
    // that reaches here is API.
    const github = createGitHubClient({ clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET })
    grantSigner ??= createGrantSigner(env.ACCESS_GRANT_KEYS).catch((error) => {
      console.error('cloud: ACCESS_GRANT_KEYS is not a valid key list', error)
      return null
    })
    latestCottaRelease ??= latestReleaseLookup('imleon/cotta', { token: env.GITHUB_TOKEN })
    return createCloudApp({ db: env.DB as unknown as Database, github, latestVersion: latestCottaRelease, grantSigner: await grantSigner }).fetch(request, env, context)
  },
} satisfies ExportedHandler<WorkerEnv>
