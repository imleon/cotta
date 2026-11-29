import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { listenServer } from './index.js'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

function server() {
  const created = createServer()
  servers.push(created)
  return created
}

describe('listenServer', () => {
  it('moves to a free port when the port is taken by another program, unless the port was asked for', async () => {
    const other = server().listen(0, '127.0.0.1')
    await new Promise((resolve) => other.once('listening', resolve))
    const taken = (other.address() as AddressInfo).port

    const cotta = server()
    const listened = await listenServer(cotta, { host: '127.0.0.1', port: taken, fallback: true })
    expect(listened).not.toBe(taken)
    expect((cotta.address() as AddressInfo).port).toBe(listened)

    await expect(listenServer(server(), { host: '127.0.0.1', port: taken, fallback: false })).rejects.toMatchObject({ code: 'EADDRINUSE' })
  })

  it('listens on the port when it is free', async () => {
    const probe = server().listen(0, '127.0.0.1')
    await new Promise((resolve) => probe.once('listening', resolve))
    const free = (probe.address() as AddressInfo).port
    await new Promise((resolve) => probe.close(resolve))
    expect(await listenServer(server(), { host: '127.0.0.1', port: free, fallback: true })).toBe(free)
  })
})
