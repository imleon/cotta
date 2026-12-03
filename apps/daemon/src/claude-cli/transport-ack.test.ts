import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { ClaudeChild } from './runner-child.js'
import { CliTransport } from './transport.js'

/** A runner-backed child without a runner: lines are fed by the test, acknowledgements recorded. */
class FakeRunnerChild extends EventEmitter implements ClaudeChild {
  readonly pid = 4242
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly written: string[] = []
  readonly acks: number[] = []
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      this.written.push(...chunk.toString().split('\n').filter(Boolean))
      callback()
    },
  })
  kill(): boolean {
    return true
  }
  acknowledge(seq: number): void {
    this.acks.push(seq)
  }
  line(seq: number, value: unknown): void {
    this.emit('line', Buffer.from(JSON.stringify(value)), seq)
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('CliTransport acknowledgements through a runner', () => {
  it('acknowledges a message once its consumer asks for the next one', async () => {
    const child = new FakeRunnerChild()
    const transport = new CliTransport(child)
    const messages = transport[Symbol.asyncIterator]()
    child.line(1, { type: 'system', subtype: 'init' })
    child.line(2, { type: 'assistant' })
    expect((await messages.next()).value).toMatchObject({ subtype: 'init' })
    expect(child.acks).toEqual([])
    expect((await messages.next()).value).toMatchObject({ type: 'assistant' })
    expect(child.acks).toEqual([1])
    child.line(3, { type: 'keep_alive' })
    expect(child.acks).toEqual([1])
    const third = messages.next()
    child.line(4, { type: 'result' })
    await third
    expect(child.acks).toEqual([1, 3])
  })

  it('holds a permission request (and everything after it) until it is answered', async () => {
    const child = new FakeRunnerChild()
    let answer!: () => void
    const transport = new CliTransport(child, {
      canUseTool: () =>
        new Promise((resolve) => {
          answer = () => resolve({ behavior: 'allow' })
        }),
    })
    const messages = transport[Symbol.asyncIterator]()
    child.line(1, { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 't1', input: { command: 'ls' } } })
    child.line(2, { type: 'assistant' })
    await messages.next()
    const pending = messages.next()
    await tick()
    expect(child.acks).toEqual([])
    answer()
    await tick()
    await tick()
    expect(child.written.some((line) => line.includes('"request_id":"r1"'))).toBe(true)
    expect(child.acks).toEqual([2])
    child.line(3, { type: 'result' })
    await pending
  })

  it('acknowledges control responses at once', async () => {
    const child = new FakeRunnerChild()
    const transport = new CliTransport(child)
    const request = transport.request({ subtype: 'interrupt' })
    await tick()
    const requestId = (JSON.parse(child.written[0] as string) as { request_id: string }).request_id
    child.line(1, { type: 'control_response', response: { subtype: 'success', request_id: requestId } })
    await request
    expect(child.acks).toEqual([1])
  })
})
