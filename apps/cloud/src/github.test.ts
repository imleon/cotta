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

  it('asks with the token when there is one, and then again after a minute', async () => {
    let now = 0
    const headers: Array<string | null> = []
    const lookup = latestReleaseLookup('imleon/cotta', {
      now: () => now,
      token: 'gh-token',
      fetch: (async (_url: string, init?: RequestInit) => {
        headers.push(new Headers(init?.headers).get('Authorization'))
        return new Response(JSON.stringify([{ tag_name: 'v0.2.0', draft: false }]), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(await lookup()).toBe('0.2.0')
    now += 59_000
    await lookup()
    expect(headers).toEqual(['Bearer gh-token'])
    now += 1_000
    await lookup()
    expect(headers).toHaveLength(2)
  })

  it('answers null when GitHub cannot be reached', async () => {
    const lookup = latestReleaseLookup('imleon/cotta', { fetch: (async () => Promise.reject(new Error('offline'))) as unknown as typeof fetch })
    expect(await lookup()).toBeNull()
  })
})
