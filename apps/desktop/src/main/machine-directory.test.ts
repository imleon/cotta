import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CloudMachine } from '@cotta/shared/cloud-protocol'
import { describe, expect, it } from 'vitest'
import type { MachineState } from '../shared/machines.js'
import type { MachineConnection } from './machine-connection.js'
import { MachineDirectory } from './machine-directory.js'

const ready: MachineState = { phase: 'ready', machine: { fingerprint: 'SHA256:mac', machineId: 'm_mac', daemonUrl: 'http://127.0.0.1:3000' } }

function cloudMachine(machineId: string, fingerprint: string, address: string | null, online = true): CloudMachine {
  return {
    machineId,
    name: machineId.replace('m_', ''),
    platform: 'linux',
    fingerprint,
    version: '0.2.0-alpha.9',
    registeredAtMs: 1,
    lastSeenAtMs: 1,
    online,
    addresses: address ? [{ url: `https://${address}`, certificateFingerprint: `sha256:${machineId}` }] : [],
  } as CloudMachine
}

function directory(account: CloudMachine[] | null, saved?: object) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cotta-machines-'))
  if (saved) writeFileSync(join(dataDir, 'machines.json'), JSON.stringify(saved))
  const local = { current: () => ready, subscribe: () => () => {}, refresh: async () => {}, knownFingerprint: () => 'SHA256:mac', dispose() {} } as unknown as MachineConnection
  let current = account
  const machines = new MachineDirectory({
    dataDir,
    local,
    shared: { identity: (() => ({ clientId: 'c', publicKey: 'p', sign: () => 's' })) as never, openExternal: () => {} },
    daemonVersion: '0.2.0-alpha.9',
    cloudMachines: async () => current,
  })
  return { machines, signOut: () => (current = null) }
}

const unpaired = (machines: MachineDirectory) => machines.list().filter((machine) => machine.kind === 'account')

describe("the account's machines this app has not paired", () => {
  it('are listed, with where they accept direct connections', async () => {
    const { machines } = directory([cloudMachine('m_mac', 'SHA256:mac', null), cloudMachine('m_tw', 'SHA256:tw', '100.116.237.81:3443'), cloudMachine('m_box', 'SHA256:box', null, false)])
    expect(unpaired(machines)).toEqual([])
    await machines.syncFromCloud()
    // This Mac is not listed again.
    expect(unpaired(machines)).toEqual([
      { id: 'account-m_tw', kind: 'account', label: 'tw', state: { phase: 'unpaired', address: '100.116.237.81:3443', online: true } },
      { id: 'account-m_box', kind: 'account', label: 'box', state: { phase: 'unpaired', address: null, online: false } },
    ])
  })

  it('leave the list once paired, or while being paired at their address', async () => {
    const pin = { certificateFingerprint: 'sha256:m_tw', machinePublicKey: 'k', machineFingerprint: 'SHA256:tw', machineId: 'm_tw' }
    const paired = directory([cloudMachine('m_tw', 'SHA256:tw', '10.0.0.9:3443')], { direct: [{ id: 'direct-1', host: '100.116.237.81', port: 3443, pin }] })
    await paired.machines.syncFromCloud()
    expect(unpaired(paired.machines)).toEqual([])

    // (A closed local port: pairing starts, and finds nothing there.)
    const pairing = directory([cloudMachine('m_tw', 'SHA256:tw', '127.0.0.1:1')])
    await pairing.machines.syncFromCloud()
    expect(unpaired(pairing.machines)).toHaveLength(1)
    pairing.machines.addDirect('127.0.0.1:1')
    expect(unpaired(pairing.machines)).toEqual([])
    pairing.machines.closeAll()
    paired.machines.closeAll()
  })

  it('are forgotten on signing out', async () => {
    const { machines } = directory([cloudMachine('m_tw', 'SHA256:tw', null)])
    await machines.syncFromCloud()
    machines.forgetAccount()
    expect(unpaired(machines)).toEqual([])
  })
})
