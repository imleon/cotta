#!/usr/bin/env node
// Builds Cotta.dmg: the app, then the signed package. The daemon is not inside: the app installs the release with
// the same version from GitHub Releases, so the two must carry one version.
// Requires a code-signing identity named "Cotta Local Signing" in the keychain (or CSC_NAME for another).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const run = (command, args) => execFileSync(command, args, { cwd: desktop, stdio: 'inherit' })
const versionOf = (dir) => JSON.parse(readFileSync(join(desktop, dir, 'package.json'), 'utf8')).version

const app = versionOf('.')
const daemon = versionOf('../daemon')
if (app !== daemon) {
  console.error(`Cotta Desktop ${app} and the daemon ${daemon} must have the same version: the app installs that daemon release.`)
  process.exit(1)
}
run('npm', ['run', 'build'])
// Publishing is the release workflow's job; electron-builder would otherwise try on a CI tag build.
run('npx', ['electron-builder', '--mac', '--arm64', '--publish', 'never', ...(process.env.CSC_NAME ? [`-c.mac.identity=${process.env.CSC_NAME}`] : [])])
