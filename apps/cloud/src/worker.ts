import { createCloudApp, type Database } from './app.js'
import { createGitHubClient, latestCottaRelease } from './github.js'

type WorkerEnv = {
  DB: D1Database
  ASSETS: Fetcher
  /** The deployment's GitHub OAuth App (defaults to Cotta's own); browser sign-in needs its secret too. */
  GITHUB_CLIENT_ID?: string
  /** Secret (`wrangler secret put GITHUB_CLIENT_SECRET`); without it only the device-code login is offered. */
  GITHUB_CLIENT_SECRET?: string
}

export default {
  fetch(request: Request, env: WorkerEnv, context: ExecutionContext): Response | Promise<Response> {
    // Static pages (the interim activation page) are served by the assets binding before the Worker runs; everything
    // that reaches here is API.
    const github = createGitHubClient({ clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET })
    return createCloudApp({ db: env.DB as unknown as Database, github, latestVersion: latestCottaRelease }).fetch(request, env, context)
  },
} satisfies ExportedHandler<WorkerEnv>
