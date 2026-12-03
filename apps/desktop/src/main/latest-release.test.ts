import { describe, expect, it } from 'vitest'
import { latestRelease, newestVersion } from './latest-release'

const respond =
  (body: unknown, ok = true) =>
  async () => ({ ok, json: async () => body })

describe('latest release', () => {
  it('finds the newest published release, pre-releases included and drafts not', async () => {
    const releases = [{ tag_name: 'v0.2.0-alpha.12', draft: true }, { tag_name: 'v0.2.0-alpha.9' }, { tag_name: 'v0.2.0-alpha.11', prerelease: true }, { tag_name: 'nightly' }]
    expect(await latestRelease('o/r', respond(releases))()).toBe('0.2.0-alpha.11')
  })

  it('is null when GitHub cannot be reached or answers otherwise', async () => {
    expect(await latestRelease('o/r', respond({ message: 'rate limited' }, false))()).toBeNull()
    expect(await latestRelease('o/r', respond({ message: 'x' }))()).toBeNull()
    expect(
      await latestRelease('o/r', async () => {
        throw new Error('offline')
      })(),
    ).toBeNull()
  })

  it('asks GitHub every ten minutes, and again soon after a failure', async () => {
    let time = 0
    let calls = 0
    let answer: unknown = [{ tag_name: 'v0.2.0-alpha.11' }]
    const lookUp = latestRelease(
      'o/r',
      async () => {
        calls += 1
        return { ok: true, json: async () => answer }
      },
      () => time,
    )
    await Promise.all([lookUp(), lookUp()])
    expect(calls).toBe(1)
    time = 9 * 60 * 1000
    expect(await lookUp()).toBe('0.2.0-alpha.11')
    expect(calls).toBe(1)
    answer = 'broken'
    time = 11 * 60 * 1000
    expect(await lookUp()).toBeNull()
    answer = [{ tag_name: 'v0.2.0-alpha.12' }]
    time += 6 * 60 * 1000
    expect(await lookUp()).toBe('0.2.0-alpha.12')
    expect(calls).toBe(3)
  })

  it('offers the later of this app’s version and the latest release', () => {
    expect(newestVersion('0.2.0-alpha.9', '0.2.0-alpha.11')).toBe('0.2.0-alpha.11')
    expect(newestVersion('0.2.0-alpha.12', '0.2.0-alpha.11')).toBe('0.2.0-alpha.12')
    expect(newestVersion('0.2.0-alpha.9', null)).toBe('0.2.0-alpha.9')
  })

  it('asks again when Settings opens, unless it just did', async () => {
    let time = 0
    let calls = 0
    let tag = 'v0.2.0-alpha.12'
    const lookUp = latestRelease(
      'o/r',
      async () => {
        calls += 1
        return { ok: true, json: async () => [{ tag_name: tag }] }
      },
      () => time,
    )
    expect(await lookUp()).toBe('0.2.0-alpha.12')
    tag = 'v0.2.0-alpha.13'
    time = 20 * 1000
    expect(await lookUp({ fresh: true })).toBe('0.2.0-alpha.12')
    time = 2 * 60 * 1000
    expect(await lookUp()).toBe('0.2.0-alpha.12')
    expect(await lookUp({ fresh: true })).toBe('0.2.0-alpha.13')
    expect(calls).toBe(2)
  })
})
