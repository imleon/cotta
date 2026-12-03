import { compareVersions } from '@cotta/shared'

/** How long a found release is kept before asking GitHub again; a failed lookup is retried sooner. */
const FOUND_TTL_MS = 60 * 60 * 1000
const FAILED_TTL_MS = 5 * 60 * 1000
const TIMEOUT_MS = 10_000

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Pick<Response, 'ok' | 'json'>>

/**
 * The newest published release of `repository` on GitHub (pre-releases included, drafts not), as a version without
 * the `v`; null when GitHub cannot be reached. Remembered for an hour, so asking often costs nothing.
 */
export function latestRelease(repository: string, fetchRelease: FetchLike, now: () => number = Date.now): () => Promise<string | null> {
  let cached: { version: string | null; until: number } | null = null
  let pending: Promise<string | null> | null = null
  const lookUp = async (): Promise<string | null> => {
    try {
      const response = await fetchRelease(`https://api.github.com/repos/${repository}/releases?per_page=20`, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) return null
      const releases = (await response.json()) as unknown
      if (!Array.isArray(releases)) return null
      let newest: string | null = null
      for (const release of releases as { tag_name?: unknown; draft?: unknown }[]) {
        const match = typeof release?.tag_name === 'string' && release.draft !== true ? /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(release.tag_name) : null
        if (match?.[1] && (!newest || compareVersions(match[1], newest) > 0)) newest = match[1]
      }
      return newest
    } catch {
      return null
    }
  }
  return async () => {
    if (cached && now() < cached.until) return cached.version
    pending ??= lookUp().then((version) => {
      cached = { version, until: now() + (version ? FOUND_TTL_MS : FAILED_TTL_MS) }
      pending = null
      return version
    })
    return pending
  }
}

/** The version machines are offered: this app's, or a later published release. */
export function newestVersion(appVersion: string, latest: string | null): string {
  return latest && compareVersions(latest, appVersion) > 0 ? latest : appVersion
}
