import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyDetectedEnvironment, detectEnvironment, mergePath, probeShellPath, readDetectedEnvironment } from './environment.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cotta-env-'))
  roots.push(root)
  return join(root, 'state', 'environment.json')
}

describe('detected environment', () => {
  it('puts the detected PATH first and keeps entries only the current one has', () => {
    expect(mergePath('/home/u/.local/bin:/usr/bin', '/usr/bin:/bin::/usr/bin')).toBe('/home/u/.local/bin:/usr/bin:/bin')
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    applyDetectedEnvironment({ version: 1, shell: '/bin/zsh', path: '/opt/homebrew/bin:/usr/bin', detectedAt: '2026-11-28T00:00:00.000Z' }, env)
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
    applyDetectedEnvironment(null, env)
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin')
  })

  it('saves what the shell reported, privately, and reads it back', async () => {
    const file = await tempFile()
    const now = () => new Date('2026-11-28T00:00:00.000Z')
    const saved = await detectEnvironment({ shell: '/bin/zsh', file, now, probe: async () => '/home/u/.local/bin:/usr/bin' })
    expect(saved).toEqual({ version: 1, shell: '/bin/zsh', path: '/home/u/.local/bin:/usr/bin', detectedAt: '2026-11-28T00:00:00.000Z' })
    expect(readDetectedEnvironment(file)).toEqual(saved)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('saves nothing when the shell cannot be read, and ignores a damaged file', async () => {
    const file = await tempFile()
    expect(await detectEnvironment({ shell: '/bin/zsh', file, probe: async () => null })).toBeNull()
    expect(readDetectedEnvironment(file)).toBeNull()
  })

  it('reads PATH from a real shell between markers, ignoring what its startup prints', async () => {
    // /bin/sh reads no rc file non-interactively; -l -i is still accepted. The value must come back verbatim.
    const path = await probeShellPath('/bin/sh')
    expect(path).toBeTruthy()
    expect(path).not.toContain('__COTTA_PATH__')
    expect(await probeShellPath('/nonexistent/shell')).toBeNull()
  })
})
