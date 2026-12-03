import { describe, expect, it } from 'vitest'
import { localTime, startLine, stopLine, timestampServerLog } from './server-log.js'

function capture() {
  const lines: string[] = []
  const target = { log: (line: string) => lines.push(line), info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) }
  return { lines, target: target as unknown as Pick<Console, 'log' | 'info' | 'warn' | 'error'> }
}

describe('server log', () => {
  it('stamps every line with the time', () => {
    const { lines, target } = capture()
    const at = new Date('2026-12-03T02:06:57.988Z')
    timestampServerLog({}, target, () => at)
    target.log('Indexed %d sessions', 12)
    target.error('failed:', 'port in use')
    expect(lines).toEqual([`[${localTime(at)}] Indexed 12 sessions`, `[${localTime(at)}] failed: port in use`])
    expect(localTime(at)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:57\.988 [+-]\d\d:\d\d$/)
  })

  it('leaves the stamping to the journal under systemd', () => {
    const { lines, target } = capture()
    timestampServerLog({ JOURNAL_STREAM: '8:123' }, target)
    target.log('Indexed 12 sessions')
    expect(lines).toEqual(['Indexed 12 sessions'])
  })

  it('says which version started, how, and what stopped it', () => {
    expect(startLine('0.2.0-alpha.13', 42, true)).toBe('Cotta 0.2.0-alpha.13 starting (pid 42, as the login service).')
    expect(startLine('0.2.0-alpha.13', 42, false)).toBe('Cotta 0.2.0-alpha.13 starting (pid 42, outside the login service).')
    expect(stopLine('SIGTERM')).toContain('SIGTERM')
    expect(stopLine('SIGINT')).toBe('Stopping (interrupted).')
  })
})
