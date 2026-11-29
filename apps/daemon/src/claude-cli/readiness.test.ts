import { describe, expect, it, vi } from 'vitest'
import { ClaudeCliReadiness, ClaudeCliUnavailableError, classifyClaudeCli, compareVersions, MINIMUM_CLAUDE_CODE_VERSION, VERIFIED_CLAUDE_CODE_VERSION } from './readiness.js'

describe('Claude Code CLI readiness', () => {
  it('compares the numeric part of versions', () => {
    expect(compareVersions('2.1.10', '2.1.9')).toBeGreaterThan(0)
    expect(compareVersions('1.9.99', '2.0.0')).toBeLessThan(0)
    expect(compareVersions('2.0.0-beta.1', '2.0.0')).toBe(0)
  })

  it('classifies a missing, unrecognized, too old, ready and unverified CLI', () => {
    expect(classifyClaudeCli(null).state).toBe('not_found')
    expect(classifyClaudeCli({ path: '/bin/claude', output: 'another tool 1.2.3' }).state).toBe('unrecognized')
    expect(classifyClaudeCli({ path: '/bin/claude', output: '1.0.0 (Claude Code)' })).toMatchObject({ state: 'unsupported', version: '1.0.0', minimumVersion: MINIMUM_CLAUDE_CODE_VERSION })
    expect(classifyClaudeCli({ path: '/bin/claude', output: `${VERIFIED_CLAUDE_CODE_VERSION} (Claude Code)` })).toMatchObject({ state: 'ready', verified: true })
    expect(classifyClaudeCli({ path: '/bin/claude', output: '99.0.0 (Claude Code)' })).toMatchObject({ state: 'ready', version: '99.0.0', verified: false })
  })

  it('keeps a ready result until a recheck, and probes again while unavailable', async () => {
    const probe = vi.fn<() => Promise<{ path: string; output: string } | null>>().mockResolvedValue(null)
    const readiness = new ClaudeCliReadiness(probe)
    expect((await readiness.status()).state).toBe('not_found')
    // Installed meanwhile: picked up without restarting.
    probe.mockResolvedValue({ path: '/bin/claude', output: '2.1.0 (Claude Code)' })
    expect((await readiness.status()).state).toBe('ready')
    await readiness.status()
    expect(probe).toHaveBeenCalledTimes(2)

    probe.mockResolvedValue({ path: '/bin/claude', output: '1.0.0 (Claude Code)' })
    expect((await readiness.status()).state).toBe('ready')
    expect((await readiness.recheck()).state).toBe('unsupported')
  })

  it('detects the environment again before a recheck probes, so a CLI installed on a new PATH is found', async () => {
    const order: string[] = []
    const readiness = new ClaudeCliReadiness(
      async () => {
        order.push('probe')
        return { path: '/home/u/.local/bin/claude', output: '2.1.0 (Claude Code)' }
      },
      async () => {
        order.push('detect')
      },
    )
    await readiness.recheck()
    expect(order).toEqual(['detect', 'probe'])
  })

  it('refuses with an explicit code and a fix', async () => {
    await expect(new ClaudeCliReadiness(async () => null).require()).rejects.toMatchObject({ code: 'claude_cli_not_found' })
    const old = new ClaudeCliReadiness(async () => ({ path: '/bin/claude', output: '1.0.0 (Claude Code)' })).require()
    await expect(old).rejects.toBeInstanceOf(ClaudeCliUnavailableError)
    await expect(old).rejects.toMatchObject({ code: 'claude_cli_unsupported', message: expect.stringContaining('claude update') })
    await expect(new ClaudeCliReadiness(async () => ({ path: '/bin/claude', output: '2.1.0 (Claude Code)' })).require()).resolves.toBeUndefined()
  })
})
