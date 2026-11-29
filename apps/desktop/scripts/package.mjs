#!/usr/bin/env node
// Builds Cotta.dmg: the daemon for this Mac (bundled with its installer), the app, then the signed package.
// Requires a code-signing identity named "Cotta Local Signing" in the login keychain (or CSC_NAME for another).
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(desktop, '../..')
const run = (command, args, cwd = desktop) => execFileSync(command, args, { cwd, stdio: 'inherit' })

const daemonDir = join(desktop, 'build/daemon')
rmSync(daemonDir, { recursive: true, force: true })
mkdirSync(daemonDir, { recursive: true })
run('node', [join(repo, 'apps/daemon/scripts/build-dist.mjs'), '--out', daemonDir], repo)
rmSync(join(daemonDir, '.sha256'), { force: true })
copyFileSync(join(repo, 'apps/daemon/install.sh'), join(daemonDir, 'install.sh'))
run('npm', ['run', 'build'])
// Publishing is the release workflow's job; electron-builder would otherwise try on a CI tag build.
run('npx', ['electron-builder', '--mac', '--arm64', '--publish', 'never', ...(process.env.CSC_NAME ? [`-c.mac.identity=${process.env.CSC_NAME}`] : [])])
