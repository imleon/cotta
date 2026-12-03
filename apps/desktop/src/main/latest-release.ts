import { compareVersions } from '@cotta/shared'

/** How long a found release is kept before asking GitHub again; a failed lookup is retried sooner. */
const FOUND_TTL_MS = 10 * 60 * 1000
const FAILED_TTL_MS = 5 * 60 * 1000
/** A fresh lookup (Settings opened) still reuses an answer this recent, so flipping tabs does not hammer GitHub. */
const FRESH_REUSE_MS = 30 * 1000
const TIMEOUT_MS = 10_000

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Pick<Response, 'ok' | 'json'>>

/**
 * The newest releases on GitHub (pre-releases included, drafts not), as versions without the `v`: `machine`, the
 * newest of all (its daemon builds are published first), and `app`, the newest whose dmg is already attached (the
 * app is added to a release after its daemon builds) with its page.
 */
export type LatestReleases = { machine: string; app: { version: string; url: string } | null }

/**
 * The newest releases of `repository` (see `LatestReleases`); null when GitHub cannot be reached. Remembered for ten
 * minutes, so asking often costs nothing; `fresh` (Settings opened) asks GitHub again unless the answer is under half
 * a minute old.
 */
export function latestRelease(repository: string, fetchRelease: FetchLike, now: () => number = Date.now): (options?: { fresh?: boolean }) => Promise<LatestReleases | null> {
  let cached: { releases: LatestReleases | null; at: number; until: number } | null = null
  let pending: Promise<LatestReleases | null> | null = null
  const lookUp = async (): Promise<LatestReleases | null> => {
    try {
      const response = await fetchRelease(`https://api.github.com/repos/${repository}/releases?per_page=20`, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) return null
      const releases = (await response.json()) as unknown
      if (!Array.isArray(releases)) return null
      let machine: string | null = null
      let app: LatestReleases['app'] = null
      for (const release of releases as { tag_name?: unknown; draft?: unknown; html_url?: unknown; assets?: unknown }[]) {
        const match = typeof release?.tag_name === 'string' && release.draft !== true ? /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(release.tag_name) : null
        const version = match?.[1]
        if (!version) continue
        if (!machine || compareVersions(version, machine) > 0) machine = version
        const hasDmg = Array.isArray(release.assets) && release.assets.some((asset) => typeof asset?.name === 'string' && asset.name.endsWith('.dmg'))
        if (hasDmg && typeof release.html_url === 'string' && (!app || compareVersions(version, app.version) > 0)) app = { version, url: release.html_url }
      }
      return machine ? { machine, app } : null
    } catch {
      return null
    }
  }
  return async (options = {}) => {
    if (cached && now() < (options.fresh ? Math.min(cached.until, cached.at + FRESH_REUSE_MS) : cached.until)) return cached.releases
    pending ??= lookUp().then((releases) => {
      cached = { releases, at: now(), until: now() + (releases ? FOUND_TTL_MS : FAILED_TTL_MS) }
      pending = null
      return releases
    })
    return pending
  }
}

/** The version machines are offered: this app's, or a later published release. */
export function newestVersion(appVersion: string, latest: string | null | undefined): string {
  return latest && compareVersions(latest, appVersion) > 0 ? latest : appVersion
}

/** A newer app to download than `appVersion`, if one is published with its dmg. */
export function newerApp(appVersion: string, latest: LatestReleases | null): { version: string; url: string } | null {
  return latest?.app && compareVersions(latest.app.version, appVersion) > 0 ? latest.app : null
}
