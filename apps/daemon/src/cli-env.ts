import { accessSync, constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { type DetectedEnvironment, detectEnvironment, environmentFilePath, readDetectedEnvironment, userShell } from './environment.js'

type Io = { log: (line: string) => void; error: (line: string) => void }

function findOnPath(name: string, path: string): string | null {
  for (const directory of path.split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue
    try {
      accessSync(join(directory, name), constants.X_OK)
      return join(directory, name)
    } catch {}
  }
  return null
}

function report(environment: DetectedEnvironment, io: Io): void {
  io.log(`Shell:  ${environment.shell}`)
  io.log(`PATH:   ${environment.path}`)
  io.log(`claude: ${findOnPath('claude', environment.path) ?? 'not found'}`)
  io.log(`node:   ${findOnPath('node', environment.path) ?? 'not found'}`)
  // Names only: values may be keys or tokens.
  const names = Object.keys(environment.env ?? {}).sort()
  io.log(`Variables: ${names.length ? `${names.length} carried over (${names.join(', ')})` : 'PATH only'}`)
  io.log(`Saved:  ${environmentFilePath()} (${environment.detectedAt})`)
}

/** `cotta env detect` saves the environment of the user's login shell; `cotta env show` prints what is saved. */
export async function envCommand(args: string[], io: Io, detect: typeof detectEnvironment = detectEnvironment): Promise<number> {
  const [subcommand = 'show'] = args
  if (subcommand === 'detect') {
    const environment = await detect()
    if (!environment) {
      io.error(`Could not read the environment of ${userShell()} (login + interactive). Check that it starts without waiting for input.`)
      return 1
    }
    report(environment, io)
    if (!findOnPath('claude', environment.path)) io.error('Claude Code was not found on this PATH. Install it, then run `cotta env detect` again (or Recheck in Settings).')
    io.log('A running server picks this up on its next start, or right away with Recheck in Settings.')
    return 0
  }
  if (subcommand === 'show') {
    const environment = readDetectedEnvironment()
    if (!environment) {
      io.log('No environment detected yet; the server uses the PATH it was started with. Run `cotta env detect`.')
      return 0
    }
    report(environment, io)
    return 0
  }
  io.error(`Unknown env command: ${subcommand}. Use \`cotta env detect\` or \`cotta env show\`.`)
  return 1
}
