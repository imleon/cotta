import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  MACHINE_HEARTBEAT_INTERVAL_MS,
  MACHINE_HEARTBEAT_SIGNATURE_HEADER,
  MAX_REPORTED_CLIENTS,
  type MachineHeartbeatRequest,
  machineHeartbeatMessage,
  machineHeartbeatResponseSchema,
  machineRegistrationMessage,
  machineRegistrationPollResponseSchema,
  machineRegistrationResponseSchema,
  type ReportedClient,
} from '@cotta/shared/cloud-protocol'
import { z } from 'zod'
import { identityDir, type MachineIdentity } from './machine-identity.js'

/** The deployed Cotta cloud; `--cloud` or COTTA_CLOUD_URL points elsewhere (e.g. `wrangler dev` on http://127.0.0.1:8787). */
export const DEFAULT_CLOUD_URL = 'https://cotta-cloud.lostleon.workers.dev'

export function cloudUrl(override?: string): string {
  return (override ?? process.env.COTTA_CLOUD_URL ?? DEFAULT_CLOUD_URL).replace(/\/+$/, '')
}

const machineRecordSchema = z.object({ machineId: z.string().min(1), cloudUrl: z.string().min(1), registeredAtMs: z.number() })
/** The cloud registration of this machine identity; it sits beside the key it was issued for. */
export type MachineRecord = z.infer<typeof machineRecordSchema>

export function machineRecordPath(dir = identityDir()): string {
  return join(dir, 'machine.json')
}

export function readMachineRecord(dir = identityDir()): MachineRecord | null {
  const path = machineRecordPath(dir)
  if (!existsSync(path)) return null
  return machineRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/** Written whole and renamed into place: the daemon's heartbeat reads it every minute, never half-written. */
function writeMachineRecord(record: MachineRecord, dir = identityDir()): void {
  const path = machineRecordPath(dir)
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

export function machinePlatform(): 'darwin' | 'linux' {
  if (process.platform === 'darwin' || process.platform === 'linux') return process.platform
  throw new Error(`Cotta daemons run on macOS or Linux, not ${process.platform}`)
}

type RegisterIo = { log(message: string): void; error(message: string): void; sleep(ms: number): Promise<void> }

/**
 * `cotta register`: binds this machine identity to a cloud account by device code. The daemon proves it holds the
 * machine key, prints a code and link, and waits while the user approves it in a signed-in browser.
 */
export async function registerMachine(input: {
  identity: MachineIdentity
  cloudUrl: string
  name?: string
  /** Register again though a record exists (the account lost the machine); the record is replaced only on success. */
  replace?: boolean
  io: RegisterIo
  fetch?: typeof fetch
  now?: () => number
  dir?: string
}): Promise<number> {
  const { identity, io } = input
  const request = input.fetch ?? fetch
  const now = input.now ?? Date.now
  const existing = readMachineRecord(input.dir)
  if (existing && !input.replace) {
    io.log(`This machine is already registered (${existing.machineId} at ${existing.cloudUrl}).`)
    return 0
  }
  const timestampMs = now()
  let response: Response
  try {
    response = await request(`${input.cloudUrl}/v1/machines/registrations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKey: identity.publicKey,
        name: (input.name ?? hostname()).trim().slice(0, 100),
        platform: machinePlatform(),
        timestampMs,
        signature: identity.sign(Buffer.from(machineRegistrationMessage(identity.publicKey, timestampMs))).toString('base64url'),
      }),
    })
  } catch (error) {
    const cause = error instanceof Error ? ((error.cause as { code?: string; message?: string } | undefined)?.code ?? (error.cause as Error | undefined)?.message ?? error.message) : String(error)
    io.error(`Could not reach ${input.cloudUrl} (${cause}).`)
    io.error('If this machine reaches the internet through a proxy, set HTTPS_PROXY in your shell profile; Cotta reads it from there.')
    return 1
  }
  if (response.status === 409) {
    io.error('This machine key is already registered to an account. Remove the machine in the cloud, or reset this machine identity, before registering again.')
    return 1
  }
  if (!response.ok) {
    io.error(`Registration failed: ${response.status} ${await response.text()}`)
    return 1
  }
  const registration = machineRegistrationResponseSchema.parse(await response.json())
  io.log(`To register this machine, open:\n\n  ${registration.verificationUrl}\n\nand confirm code ${registration.userCode}.`)
  io.log(`Machine fingerprint: ${identity.fingerprint}`)
  while (now() < registration.expiresAtMs) {
    await io.sleep(registration.pollIntervalMs)
    // A failed poll (a network hiccup) is retried at the next interval.
    const poll = await request(`${input.cloudUrl}/v1/machines/registrations/${encodeURIComponent(registration.registrationId)}/poll`, { method: 'POST' }).catch(() => null)
    if (!poll?.ok) continue
    const result = machineRegistrationPollResponseSchema.parse(await poll.json())
    if (result.status === 'approved') {
      writeMachineRecord({ machineId: result.machineId, cloudUrl: input.cloudUrl, registeredAtMs: now() }, input.dir)
      io.log(`Registered as ${result.machineId}.`)
      return 0
    }
    if (result.status === 'expired') break
  }
  io.error('The registration code expired. Run cotta register again.')
  return 1
}

/** Where clients can reach this daemon directly, with the certificate they pin (see direct-listener). */
export type DirectAddress = { url: string; certificateFingerprint: string; interface?: string }

/** What the heartbeat says about this machine's trusted clients, and does with the revocations the cloud sends back. */
export type HeartbeatClients = {
  /** Every client this machine trusts or has revoked; the newest are reported when there are more than fit. */
  list(): ReportedClient[]
  /** Clients the account revoked (for this machine or all of them); only ever narrows who may use this machine. */
  revoke(clientIds: readonly string[]): void
}

/** One signed heartbeat. Returns the HTTP status (0 when the cloud could not be reached). */
export async function sendHeartbeat(input: {
  identity: MachineIdentity
  record: MachineRecord
  version: string
  addresses?: () => DirectAddress[]
  clients?: HeartbeatClients
  fetch?: typeof fetch
  now?: () => number
}): Promise<number> {
  const reported = input.addresses?.() ?? []
  const addresses = reported.map(({ url, certificateFingerprint }) => ({ url, certificateFingerprint }))
  const directInterface = reported.find((address) => address.interface)?.interface
  const clients = input.clients?.list().slice(-MAX_REPORTED_CLIENTS)
  // Sent only when there are some, so a machine without direct connections sends what any cloud version accepts.
  const body: MachineHeartbeatRequest = {
    timestampMs: (input.now ?? Date.now)(),
    version: input.version,
    platform: machinePlatform(),
    ...(addresses.length ? { addresses } : {}),
    ...(addresses.length && directInterface ? { directInterface } : {}),
    ...(clients ? { clients } : {}),
  }
  const status = await postHeartbeat(input, body)
  // A cloud from before directInterface refuses the whole heartbeat: sent again without it.
  if (status === 400 && body.directInterface) {
    const { directInterface: _, ...older } = body
    return postHeartbeat(input, older)
  }
  return status
}

async function postHeartbeat(input: { identity: MachineIdentity; record: MachineRecord; clients?: HeartbeatClients; fetch?: typeof fetch }, body: MachineHeartbeatRequest): Promise<number> {
  const text = JSON.stringify(body)
  const signature = input.identity.sign(Buffer.from(machineHeartbeatMessage(input.record.machineId, createHash('sha256').update(text).digest('hex')))).toString('base64url')
  try {
    const response = await (input.fetch ?? fetch)(`${input.record.cloudUrl}/v1/machines/${encodeURIComponent(input.record.machineId)}/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signature },
      body: text,
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok && input.clients) {
      const reply = machineHeartbeatResponseSchema.safeParse(await response.json().catch(() => null))
      if (reply.success && reply.data.revokeClients?.length) input.clients.revoke(reply.data.revokeClients)
    }
    return response.status
  } catch {
    return 0
  }
}

/**
 * Sends a heartbeat now and then every minute while the daemon runs. The machine record is read on every beat, so a
 * machine registered while the daemon runs (from Desktop, or `cotta register` in a terminal) shows online without a
 * restart, and an unregistered one sends nothing. Failures never affect local operation; only a change between
 * reachable and unreachable is logged, so an offline cloud does not flood the log.
 */
export function startCloudHeartbeat(input: {
  identity: MachineIdentity
  record: () => MachineRecord | null
  version: string
  addresses?: () => DirectAddress[]
  clients?: HeartbeatClients
  fetch?: typeof fetch
  intervalMs?: number
  log?: (message: string) => void
}): (() => void) & { beatNow(): Promise<void> } {
  const log = input.log ?? ((message: string) => console.log(message))
  let lastStatus: number | null = null
  let stopped = false
  const beat = async () => {
    try {
      await beatOnce()
    } catch (error) {
      // A heartbeat runs on its own timer, with nothing awaiting it: a failure (an unreadable machine record, a bad
      // reply) is logged, never left to take the daemon down.
      log(`Cloud heartbeat skipped: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const beatOnce = async () => {
    const record = input.record()
    if (!record) return
    const status = await sendHeartbeat({ ...input, record })
    if (stopped || status === lastStatus) return
    if (status === 200) log(`Cloud heartbeat ok (${record.machineId})`)
    else if (status === 404) log('Cloud no longer knows this machine; run cotta register again after resetting its identity.')
    else log(`Cloud heartbeat failed (${status === 0 ? 'unreachable' : status}); local operation continues.`)
    lastStatus = status
  }
  void beat()
  const timer = setInterval(() => void beat(), input.intervalMs ?? MACHINE_HEARTBEAT_INTERVAL_MS)
  timer.unref()
  const stop = () => {
    stopped = true
    clearInterval(timer)
  }
  // Out of turn, when something the cloud shows changed (the direct address moved, a client was trusted or revoked)
  // and should not wait a minute.
  return Object.assign(stop, { beatNow: () => (stopped ? Promise.resolve() : beat()) })
}
