import { MACHINE_API_VERSION, MIN_MACHINE_API_VERSION, machineCompatibility } from '@cotta/shared'
import { describe, expect, it } from 'vitest'

describe('machine compatibility', () => {
  it('works with every machine API from the oldest supported to this release', () => {
    for (let version = MIN_MACHINE_API_VERSION; version <= MACHINE_API_VERSION; version += 1) expect(machineCompatibility(version)).toBe('ok')
  })

  it('reads a daemon that reports no API version as version 1', () => {
    expect(machineCompatibility(undefined)).toBe(machineCompatibility(1))
  })

  it('says which side to update when they do not match', () => {
    expect(machineCompatibility(MACHINE_API_VERSION + 1)).toBe('app_too_old')
    if (MIN_MACHINE_API_VERSION > 1) expect(machineCompatibility(MIN_MACHINE_API_VERSION - 1)).toBe('machine_too_old')
  })
})
