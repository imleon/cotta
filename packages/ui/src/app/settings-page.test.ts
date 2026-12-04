import { describe, expect, it } from 'vitest'

describe('release versions', () => {
  it('order prereleases before their release, numerically', async () => {
    const { compareVersions } = await import('./settings-page')
    expect(compareVersions('0.2.0-alpha.6', '0.2.0-alpha.7')).toBeLessThan(0)
    expect(compareVersions('0.2.0-alpha.10', '0.2.0-alpha.9')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0-alpha.7', '0.2.0')).toBeLessThan(0)
    expect(compareVersions('0.2.1', '0.2.0')).toBeGreaterThan(0)
    expect(compareVersions('0.2.0-alpha.7', '0.2.0-alpha.7')).toBe(0)
  })
})
