import { describe, expect, it } from 'vitest'
import { latestReleaseLookup } from './github.js'

describe('latest release', () => {
  it('takes the newest tagged release, pre-releases included and drafts not, and remembers it for a while', async () => {
    let now = 0
    let calls = 0
    let releases: unknown = [
      { tag_name: 'v0.2.0-alpha.9', draft: false },
      { tag_name: 'v0.2.0-alpha.21', draft: true },
      { tag_name: 'v0.2.0-alpha.20', draft: false },
      { tag_name: 'nightly', draft: false },
    ]
    const lookup = latestReleaseLookup('imleon/cotta', {
      now: () => now,
      fetch: (async () => {
        calls += 1
        return new Response(JSON.stringify(releases), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(await lookup()).toBe('0.2.0-alpha.20')
    releases = [{ tag_name: 'v0.2.0-alpha.21', draft: false }]
    now += 60_000
    expect(await lookup()).toBe('0.2.0-alpha.20')
    expect(calls).toBe(1)
    now += 10 * 60_000
    expect(await lookup()).toBe('0.2.0-alpha.21')
  })

  it('answers null when GitHub cannot be reached', async () => {
    const lookup = latestReleaseLookup('imleon/cotta', { fetch: (async () => Promise.reject(new Error('offline'))) as unknown as typeof fetch })
    expect(await lookup()).toBeNull()
  })
})
