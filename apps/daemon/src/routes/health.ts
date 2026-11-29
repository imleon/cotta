import type { BuildInfoResponse, ClaudeCliStatus, HealthResponse } from '@cotta/shared'
import type { Hono } from 'hono'
import type { ClaudeCliReadiness } from '../claude-cli/readiness.js'
import { cottaGitCommit, cottaVersion } from '../cotta-home.js'

const version = cottaVersion()
const commit = cottaGitCommit()

export function registerHealthRoute(app: Hono, claudeCli: Pick<ClaudeCliReadiness, 'status' | 'recheck'>): void {
  // Public (auth bypass): liveness only, no build details.
  app.get('/api/health', (c) => {
    const response: HealthResponse = {
      ok: true,
      service: 'cotta-server',
    }
    return c.json(response)
  })
  app.get('/api/build-info', async (c) => {
    const cli = await claudeCli.status()
    const response: BuildInfoResponse = {
      version,
      commit,
      claudeCodeCliVersion: cli.state === 'ready' ? cli.version : null,
      uptimeSeconds: Math.floor(process.uptime()),
    }
    return c.json(response)
  })
  app.get('/api/machine/claude-cli', async (c) => c.json((await claudeCli.status()) satisfies ClaudeCliStatus))
  // After the user installs or updates Claude Code; a ready result is otherwise kept for the daemon's life.
  app.post('/api/machine/claude-cli/recheck', async (c) => c.json((await claudeCli.recheck()) satisfies ClaudeCliStatus))
}
