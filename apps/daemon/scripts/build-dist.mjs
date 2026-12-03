#!/usr/bin/env node
// Builds the self-contained daemon tarball for the platform this runs on (stage 4, E3):
//
//   cotta-<version>-<platform>/
//     bin/cotta        launcher: bundled Node on the bundled daemon
//     bin/cotta-runner the runner that holds Claude Code's pipes (apps/runner); required, Claude Code runs only under it
//     node/bin/node    Node runtime (NODE_VERSION), checksum-verified from nodejs.org
//     app/             the daemon package (dist/cli.js) with its production dependencies
//
// Native modules (node-pty) must match the bundled Node, so each platform is built on its own machine; release CI
// runs this on one runner per platform. Usage: node apps/daemon/scripts/build-dist.mjs [--out dir] [--runner path]

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/** Node LTS the daemon ships with. node:sqlite needs ≥ 22.13; node-pty needs a prebuilt for its ABI. */
const NODE_VERSION = '24.22.3'
/** Platforms the daemon ships for (E2: Apple Silicon only on macOS). */
const SUPPORTED = new Set(['linux-x64', 'linux-arm64', 'darwin-arm64'])

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const { values } = parseArgs({ options: { out: { type: 'string', default: join(repoRoot, 'dist-release') }, runner: { type: 'string' } } })
const outDir = resolve(values.out)
// The runner binary built for this platform (cargo): the daemon starts Claude Code only under it.
const runnerPath = values.runner ? resolve(values.runner) : null
if (!runnerPath) {
  console.error('--runner <path> is required (cargo build --release in apps/runner)')
  process.exit(1)
}
if (!existsSync(runnerPath)) {
  console.error(`No runner binary at ${runnerPath}`)
  process.exit(1)
}

const platform = `${process.platform}-${process.arch}`
if (!SUPPORTED.has(platform)) {
  console.error(`Unsupported build platform ${platform}; supported: ${[...SUPPORTED].join(', ')}`)
  process.exit(1)
}
const version = JSON.parse(readFileSync(join(repoRoot, 'apps/daemon/package.json'), 'utf8')).version
const name = `cotta-${version}-${platform}`
const work = mkdtempSync(join(tmpdir(), 'cotta-dist-'))
const stage = join(work, name)

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`)
  return execFileSync(command, args, { stdio: 'inherit', ...options })
}

async function download(url, file) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  writeFileSync(file, Buffer.from(await response.arrayBuffer()))
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

try {
  mkdirSync(stage, { recursive: true })

  // 1. The daemon package, staged with `npm pack` (prepack builds shared and the bundle).
  run('npm', ['pack', '--workspace', 'cotta', '--pack-destination', work], { cwd: repoRoot })
  const packed = readdirSync(work).find((entry) => entry.endsWith('.tgz'))
  run('tar', ['-xzf', join(work, packed), '-C', work])
  renameSync(join(work, 'package'), join(stage, 'app'))
  // npm resolves devDependencies even with --omit=dev, and the workspace-only @cotta/shared (inlined in the bundle)
  // is not on the registry; the build scripts do not apply to the built package either.
  const manifestPath = join(stage, 'app/package.json')
  const { devDependencies: _dev, scripts: _scripts, ...manifest } = JSON.parse(readFileSync(manifestPath, 'utf8'))
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  // 2. Node, verified against the release's published checksums.
  const nodeOs = process.platform === 'darwin' ? 'darwin' : 'linux'
  const nodeName = `node-v${NODE_VERSION}-${nodeOs}-${process.arch}`
  const nodeArchive = join(work, `${nodeName}.tar.gz`)
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/${nodeName}.tar.gz`, nodeArchive)
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`, join(work, 'SHASUMS256.txt'))
  const expected = readFileSync(join(work, 'SHASUMS256.txt'), 'utf8')
    .split('\n')
    .find((line) => line.endsWith(`  ${nodeName}.tar.gz`))
    ?.split(/\s+/)[0]
  if (!expected || expected !== sha256(nodeArchive)) throw new Error(`Checksum mismatch for ${nodeName}.tar.gz`)
  run('tar', ['-xzf', nodeArchive, '-C', work, `${nodeName}/bin/node`, `${nodeName}/LICENSE`])
  mkdirSync(join(stage, 'node/bin'), { recursive: true })
  renameSync(join(work, nodeName, 'bin/node'), join(stage, 'node/bin/node'))
  renameSync(join(work, nodeName, 'LICENSE'), join(stage, 'node/LICENSE'))
  const node = join(stage, 'node/bin/node')

  // 3. Production dependencies. Install scripts are skipped, then node-pty's own install step runs under the
  //    bundled Node, so its native binary (a prebuilt download, or a local build) matches that Node's ABI.
  const bundledPath = `${join(stage, 'node/bin')}:${process.env.PATH}`
  run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund'], { cwd: join(stage, 'app') })
  const pty = join(stage, 'app/node_modules/@homebridge/node-pty-prebuilt-multiarch')
  const ptyInstall = JSON.parse(readFileSync(join(pty, 'package.json'), 'utf8')).scripts.install
  run('sh', ['-c', ptyInstall], { cwd: pty, env: { ...process.env, PATH: `${join(pty, 'node_modules/.bin')}:${join(stage, 'app/node_modules/.bin')}:${bundledPath}` } })

  // 4. Launcher. Paths stay as invoked (through ~/.cotta/current), so a service definition survives upgrades.
  mkdirSync(join(stage, 'bin'))
  writeFileSync(
    join(stage, 'bin/cotta'),
    `#!/bin/sh
# Cotta launcher: the bundled Node runs the bundled daemon.
set -e
self="$0"
# Follow links to this file (e.g. ~/.local/bin/cotta), but not the directories above it.
while [ -L "$self" ]; do
  target=$(readlink "$self")
  case "$target" in /*) self="$target" ;; *) self="$(dirname "$self")/$target" ;; esac
done
root=$(cd "$(dirname "$self")/.." && pwd -L)
COTTA_INSTALL_ROOT="$root"
export COTTA_INSTALL_ROOT
exec "$root/node/bin/node" --disable-warning=ExperimentalWarning "$root/app/dist/cli.js" "$@"
`,
  )
  chmodSync(join(stage, 'bin/cotta'), 0o755)
  copyFileSync(runnerPath, join(stage, 'bin/cotta-runner'))
  chmodSync(join(stage, 'bin/cotta-runner'), 0o755)

  // 5. Smoke test: the launcher runs, and a PTY spawns under the bundled Node.
  run(join(stage, 'bin/cotta'), ['--version'])
  run(
    node,
    ['-e', "const p=require('@homebridge/node-pty-prebuilt-multiarch').spawn('/bin/sh',['-c','echo pty-ok'],{});let o='';p.onData(d=>o+=d);p.onExit(()=>{if(!o.includes('pty-ok'))process.exit(1)})"],
    {
      cwd: join(stage, 'app'),
    },
  )

  // The runner starts on this platform: without arguments it prints its usage and exits 2.
  if (runnerPath) {
    const probe = spawnSync(join(stage, 'bin/cotta-runner'), [], { encoding: 'utf8' })
    if (probe.status !== 2 || !probe.stderr.includes('usage: cotta-runner')) throw new Error(`bin/cotta-runner did not run: ${probe.error ?? probe.stderr}`)
  }

  // 6. Archive and checksum.
  mkdirSync(outDir, { recursive: true })
  const archive = join(outDir, `${name}.tar.gz`)
  run('tar', ['-czf', archive, '-C', work, name])
  writeFileSync(`${archive}.sha256`, `${sha256(archive)}  ${name}.tar.gz\n`)
  console.log(`Built ${archive}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
