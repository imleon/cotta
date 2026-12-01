import { constants } from 'node:fs'
import { access, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Hono } from 'hono'
import { normalizeProjectPath, projectIdFromPath } from './project-path.js'

const MAX_ENTRIES = 2000

export type DirectoryListing = {
  path: string
  /** null at the filesystem root. */
  parent: string | null
  home: string
  /** The project a session started here belongs to. */
  projectId: string
  /** Whether a session can start here: the user can read, write and enter it. */
  usable: boolean
  directories: Array<{ name: string; path: string; hidden: boolean }>
  /** More subdirectories than were listed. */
  truncated: boolean
}

async function usable(path: string): Promise<boolean> {
  return access(path, constants.R_OK | constants.W_OK | constants.X_OK).then(
    () => true,
    () => false,
  )
}

/** Lists the subdirectories of `path` (home when absent): the directory picker for a first session (stage 4, P7). */
export async function listDirectory(path: string | undefined, home = homedir()): Promise<DirectoryListing | { error: 'invalid_path' | 'not_a_directory' | 'not_readable' }> {
  if (path !== undefined && !isAbsolute(path)) return { error: 'invalid_path' }
  const target = normalizeProjectPath(resolve(path ?? home))
  try {
    if (!(await stat(target)).isDirectory()) return { error: 'not_a_directory' }
  } catch {
    return { error: 'not_a_directory' }
  }
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(target, { withFileTypes: true })
  } catch {
    return { error: 'not_readable' }
  }
  const directories: DirectoryListing['directories'] = []
  for (const entry of entries) {
    const full = join(target, entry.name)
    // A link to a directory counts as one; a broken link or a link to a file does not.
    const isDirectory =
      entry.isDirectory() ||
      (entry.isSymbolicLink() &&
        (await stat(full).then(
          (info) => info.isDirectory(),
          () => false,
        )))
    if (isDirectory) directories.push({ name: entry.name, path: full, hidden: entry.name.startsWith('.') })
  }
  directories.sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
  const parent = target === '/' ? null : dirname(target)
  return {
    path: target,
    parent,
    home: normalizeProjectPath(home),
    projectId: projectIdFromPath(target),
    usable: await usable(target),
    directories: directories.slice(0, MAX_ENTRIES),
    truncated: directories.length > MAX_ENTRIES,
  }
}

/** `GET /api/directories?path=/abs/dir`: only directories, as the daemon's OS user sees them. */
export function registerDirectoryRoutes(app: Hono, options: { home?: () => string } = {}): void {
  app.get('/api/directories', async (c) => {
    const listing = await listDirectory(c.req.query('path') || undefined, options.home?.() ?? homedir())
    if ('error' in listing) return c.json({ error: listing.error }, listing.error === 'invalid_path' ? 400 : 404)
    return c.json(listing)
  })
}
