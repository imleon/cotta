import { format } from 'node:util'

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error'

/**
 * Prefixes each line the server writes with the time, so `~/.cotta/cotta.log` (launchd, or `cotta start` in the
 * background) shows when it started, stopped and what happened between. Under systemd the journal stamps every line
 * itself (it sets JOURNAL_STREAM when the output goes there), so nothing is added.
 */
export function timestampServerLog(env: NodeJS.ProcessEnv = process.env, target: Pick<Console, ConsoleMethod> = console, now: () => Date = () => new Date()): void {
  if (env.JOURNAL_STREAM) return
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const write = target[method].bind(target)
    target[method] = (...args: unknown[]) => write(`[${localTime(now())}] ${format(...args)}`)
  }
}

/** The machine's local time with its offset (`2026-12-02 18:06:57.988 -08:00`): readable, and still unambiguous. */
export function localTime(date: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)} ${zone}`
}

/** The first line of a server's run: its version, process and how it was started. */
export function startLine(version: string, pid: number, service: boolean): string {
  return `Cotta ${version} starting (pid ${pid}, ${service ? 'as the login service' : 'outside the login service'}).`
}

/** The last line of a server's run: what stopped it. */
export function stopLine(signal: NodeJS.Signals): string {
  return signal === 'SIGINT' ? 'Stopping (interrupted).' : `Stopping (${signal}: the service was stopped or restarted, e.g. by an update or \`cotta stop\`).`
}
