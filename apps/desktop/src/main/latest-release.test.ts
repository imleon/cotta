import { describe, expect, it } from 'vitest'
import { latestRelease, newerApp, newestVersion } from './latest-release'

const respond =
  (body: unknown, ok = true) =>
  async () => ({ ok, json: async () => body })

describe('latest release', () => {
  it('finds the newest published release, pre-releases included and drafts not', async () => {
    const releases = [{ tag_name: 'v0.2.0-alpha.12', draft: true }, { tag_name: 'v0.2.0-alpha.9' }, { tag_name: 'v0.2.0-alpha.11', prerelease: true }, { tag_name: 'nightly' }]
    expect((await latestRelease('o/r', respond(releases))())?.machine).toBe('0.2.0-alpha.11')
  })

  it('offers the app only from a release whose dmg is attached', async () => {
    const dmg = (version: string) => ({ name: `Cotta-${version}-arm64.dmg` })
    const releases = [
      // Published with its daemon builds; the app is still being built.
      { tag_name: 'v0.2.0-alpha.15', html_url: 'https://gh/v15', assets: [{ name: 'cotta-0.2.0-alpha.15-darwin-arm64.tar.gz' }] },
      { tag_name: 'v0.2.0-alpha.14', html_url: 'https://gh/v14', assets: [dmg('0.2.0-alpha.14')] },
    ]
    const latest = await latestRelease('o/r', respond(releases))()
    expect(latest).toEqual({ machine: '0.2.0-alpha.15', app: { version: '0.2.0-alpha.14', url: 'https://gh/v14' } })
    expect(newerApp('0.2.0-alpha.13', latest)).toEqual({ version: '0.2.0-alpha.14', url: 'https://gh/v14' })
    expect(newerApp('0.2.0-alpha.14', latest)).toBeNull()
    expect(newerApp('0.2.0-alpha.13', null)).toBeNull()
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
    expect((await lookUp())?.machine).toBe('0.2.0-alpha.11')
    expect(calls).toBe(1)
    answer = 'broken'
    time = 11 * 60 * 1000
    expect(await lookUp()).toBeNull()
    answer = [{ tag_name: 'v0.2.0-alpha.12' }]
    time += 6 * 60 * 1000
    expect((await lookUp())?.machine).toBe('0.2.0-alpha.12')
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
    expect((await lookUp())?.machine).toBe('0.2.0-alpha.12')
    tag = 'v0.2.0-alpha.13'
    time = 20 * 1000
    expect((await lookUp({ fresh: true }))?.machine).toBe('0.2.0-alpha.12')
    time = 2 * 60 * 1000
    expect((await lookUp())?.machine).toBe('0.2.0-alpha.12')
    expect((await lookUp({ fresh: true }))?.machine).toBe('0.2.0-alpha.13')
    expect(calls).toBe(2)
  })
})
