import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { type DirectoryListing, registerDirectoryRoutes } from './directory-routes.js'
import { projectPathFromId } from './project-path.js'

function tree() {
  const home = mkdtempSync(join(tmpdir(), 'cotta-dirs-'))
  for (const dir of ['beta', 'Alpha', 'project10', 'project9', '.config']) mkdirSync(join(home, dir))
  writeFileSync(join(home, 'notes.txt'), '')
  symlinkSync(join(home, 'beta'), join(home, 'link-to-beta'))
  symlinkSync(join(home, 'notes.txt'), join(home, 'link-to-file'))
  symlinkSync(join(home, 'gone'), join(home, 'broken-link'))
  const app = new Hono()
  registerDirectoryRoutes(app, { home: () => home })
  return { home, app }
}

describe('browsing directories for a first session', () => {
  it('lists only directories, home first, hidden ones last, in natural order', async () => {
    const { home, app } = tree()
    const listing = (await (await app.request('/api/directories')).json()) as DirectoryListing
    expect(listing.path).toBe(home)
    expect(listing.home).toBe(home)
    expect(listing.usable).toBe(true)
    expect(projectPathFromId(listing.projectId)).toBe(home)
    expect(listing.directories.map(({ name }) => name)).toEqual(['Alpha', 'beta', 'link-to-beta', 'project9', 'project10', '.config'])
    expect(listing.directories.at(-1)).toEqual({ name: '.config', path: join(home, '.config'), hidden: true })
  })

  it('goes into a directory and up to its parent', async () => {
    const { home, app } = tree()
    const listing = (await (await app.request(`/api/directories?path=${encodeURIComponent(join(home, 'beta'))}`)).json()) as DirectoryListing
    expect(listing.path).toBe(join(home, 'beta'))
    expect(listing.parent).toBe(home)
    expect(listing.directories).toEqual([])
    const root = (await (await app.request('/api/directories?path=/')).json()) as DirectoryListing
    expect(root.parent).toBeNull()
  })

  it('refuses a relative path, a file and a missing directory', async () => {
    const { home, app } = tree()
    expect((await app.request('/api/directories?path=beta')).status).toBe(400)
    expect(await (await app.request(`/api/directories?path=${encodeURIComponent(join(home, 'notes.txt'))}`)).json()).toEqual({ error: 'not_a_directory' })
    expect((await app.request(`/api/directories?path=${encodeURIComponent(join(home, 'missing'))}`)).status).toBe(404)
  })

  it.skipIf(process.getuid?.() === 0)('marks a directory the user cannot write as not usable for a session', async () => {
    const { home, app } = tree()
    const readOnly = join(home, 'Alpha')
    chmodSync(readOnly, 0o555)
    try {
      const listing = (await (await app.request(`/api/directories?path=${encodeURIComponent(readOnly)}`)).json()) as DirectoryListing
      expect(listing.usable).toBe(false)
    } finally {
      chmodSync(readOnly, 0o755)
    }
  })
})
