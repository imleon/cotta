// Development only: macOS shows the bundle's own name in the menu bar and Dock, which for `electron-vite dev` is
// the stock Electron.app. Rename that local copy to "Cotta Dev" so it is not mistaken for the installed Cotta.
import { execFileSync } from 'node:child_process'
import { existsSync, utimesSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const NAME = 'Cotta Dev'

if (process.platform === 'darwin') {
  try {
    const bundle = join(dirname(createRequire(import.meta.url).resolve('electron')), 'dist/Electron.app')
    const plist = join(bundle, 'Contents/Info.plist')
    const current = existsSync(plist) ? execFileSync('plutil', ['-extract', 'CFBundleName', 'raw', plist], { encoding: 'utf8' }).trim() : NAME
    if (current !== NAME) {
      for (const key of ['CFBundleName', 'CFBundleDisplayName']) execFileSync('plutil', ['-replace', key, '-string', NAME, plist])
      // The edited Info.plist no longer matches the ad-hoc signature; sign the local copy again.
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' })
      const now = new Date()
      utimesSync(bundle, now, now)
      console.log(`[desktop] development Electron.app renamed to ${NAME}`)
    }
  } catch (error) {
    console.warn(`[desktop] could not rename the development Electron.app: ${error instanceof Error ? error.message : error}`)
  }
}
