import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** The lines of install.sh that point `current` at the installed version, run as they are with the system's `mv`. */
const installScript = readFileSync(new URL('../install.sh', import.meta.url), 'utf8')
const start = installScript.indexOf('rm -f "$COTTA_HOME/current.new"')
const end = installScript.indexOf('\n', installScript.indexOf('could not switch'))
const switchLines = installScript.slice(start, end)

const pruneStart = installScript.indexOf('removed=""')
const pruneEnd = installScript.indexOf('\n', installScript.indexOf('Removed older versions'))
const pruneLines = installScript.slice(pruneStart, pruneEnd)

/** The lines that remove older versions, after switching from `previous` to `version`; prints what they say. */
function prune(home: string, previous: string, version: string): string {
  return execFileSync('sh', ['-c', `set -e\nsay() { echo "$*"; }\n${pruneLines}`], { env: { ...process.env, COTTA_HOME: home, previous, version }, encoding: 'utf8' })
}

function switchTo(home: string, version: string): void {
  execFileSync('sh', ['-c', `set -e\nfail() { echo "$*" >&2; exit 1; }\n${switchLines}`], { env: { ...process.env, COTTA_HOME: home, version } })
}

describe('install.sh switching versions', () => {
  it('replaces the current link on every upgrade, and clears links earlier installers left inside a version', () => {
    expect(start).toBeGreaterThan(0)
    const home = mkdtempSync(join(tmpdir(), 'cotta-install-'))
    for (const version of ['0.1', '0.2', '0.3']) mkdirSync(join(home, 'versions', version), { recursive: true })
    writeFileSync(join(home, 'versions', '0.1', 'marker'), '')
    // The first install, and the stray link the old `mv` dropped into the version it followed.
    symlinkSync('versions/0.1', join(home, 'current'))
    symlinkSync('versions/0.9', join(home, 'versions', '0.1', 'current.new'))

    switchTo(home, '0.2')
    expect(readlinkSync(join(home, 'current'))).toBe('versions/0.2')
    switchTo(home, '0.3')
    expect(readlinkSync(join(home, 'current'))).toBe('versions/0.3')
    expect(existsSync(join(home, 'versions', '0.1', 'current.new'))).toBe(false)
    expect(existsSync(join(home, 'versions', '0.2', 'current.new'))).toBe(false)
    expect(existsSync(join(home, 'versions', '0.1', 'marker'))).toBe(true)
  })

  it('keeps the new version and the one it replaces, and removes the older ones', () => {
    expect(pruneStart).toBeGreaterThan(0)
    const home = mkdtempSync(join(tmpdir(), 'cotta-install-'))
    for (const version of ['0.1', '0.2', '0.3', '0.4']) mkdirSync(join(home, 'versions', version, 'bin'), { recursive: true })
    writeFileSync(join(home, 'versions', 'stray-file'), '')
    expect(prune(home, '0.3', '0.4').trim()).toBe('Removed older versions: 0.1 0.2')
    expect(readdirSync(join(home, 'versions')).sort()).toEqual(['0.3', '0.4', 'stray-file'])
    // Nothing older left: nothing said.
    expect(prune(home, '0.3', '0.4')).toBe('')
  })
})
