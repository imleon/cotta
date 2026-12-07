import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import {
  type GrantKey,
  type GrantRevocation,
  grantKeySchema,
  grantRevocationSchema,
  MACHINE_HEARTBEAT_INTERVAL_MS,
  MACHINE_HEARTBEAT_SIGNATURE_HEADER,
  type MachineHeartbeatRequest,
  machineHeartbeatMessage,
  machineHeartbeatResponseSchema,
  machineRegistrationMessage,
  machineRegistrationPollResponseSchema,
  machineRegistrationResponseSchema,
} from '@cotta/shared/cloud-protocol'
import { z } from 'zod'
import { identityDir, type MachineIdentity } from './machine-identity.js'

/** The deployed Cotta cloud; `--cloud` or COTTA_CLOUD_URL points elsewhere (e.g. `wrangler dev` on http://127.0.0.1:8787). */
export const DEFAULT_CLOUD_URL = 'https://cotta-cloud.lostleon.workers.dev'

export function cloudUrl(override?: string): string {
  return (override ?? process.env.COTTA_CLOUD_URL ?? DEFAULT_CLOUD_URL).replace(/\/+$/, '')
}

const machineRecordSchema = z.object({
  machineId: z.string().min(1),
  cloudUrl: z.string().min(1),
  registeredAtMs: z.number(),
  /** The account this machine belongs to, and what it needs to admit that account's apps (from the cloud). */
  accountId: z.string().min(1).optional(),
  grantKeys: z.array(grantKeySchema).optional(),
  grantRevocations: z.array(grantRevocationSchema).optional(),
})
/** The cloud registration of this machine identity; it sits beside the key it was issued for. */
export type MachineRecord = z.infer<typeof machineRecordSchema>

/**
 * Who may use this machine: the apps of `accountId`, with a grant signed by one of `grantKeys` and not revoked. Null
 * while the machine is on no account (or its cloud has not yet sent the keys): then no app gets in.
 */
export type AccountTrust = { accountId: string; grantKeys: GrantKey[]; grantRevocations: GrantRevocation[] }

export function accountTrust(record: MachineRecord | null): AccountTrust | null {
  if (!record?.accountId || !record.grantKeys?.length) return null
  return { accountId: record.accountId, grantKeys: record.grantKeys, grantRevocations: record.grantRevocations ?? [] }
}

export function machineRecordPath(dir = identityDir()): string {
  return join(dir, 'machine.json')
}

export function readMachineRecord(dir = identityDir()): MachineRecord | null {
  const path = machineRecordPath(dir)
  if (!existsSync(path)) return null
  return machineRecordSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
}

/**
 * The machine record as a function, re-read only when the file changed: requests check the account trust on every
 * call, and `cotta register` (another process) or the heartbeat may rewrite it at any time.
 */
export function machineRecordReader(dir = identityDir()): () => MachineRecord | null {
  let cached: { key: string; record: MachineRecord | null } | null = null
  return () => {
    let key = 'absent'
    try {
      const stat = statSync(machineRecordPath(dir))
      key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch {}
    if (cached?.key !== key) cached = { key, record: key === 'absent' ? null : readMachineRecord(dir) }
    return cached.record
  }
}

/** Written whole and renamed into place: the daemon's heartbeat reads it every minute, never half-written. */
export function writeMachineRecord(record: MachineRecord, dir = identityDir()): void {
  const path = machineRecordPath(dir)
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

/** The host name, for the account to follow; None when it isn't a name the cloud takes (empty, control characters). */
export function machineHostname(): string | undefined {
  const name = hostname().trim().slice(0, 100)
  return name && !/\p{Cc}/u.test(name) ? name : undefined
}

/**
 * The OS user this daemon runs as, reported so the account tells apart the daemons of several users of one host (each
 * its own machine). None when the system can't say, or the name isn't one the cloud takes (spaces, control characters).
 */
export function machineUser(): string | undefined {
  try {
    const name = userInfo().username
    return name && name.length <= 64 && !/[\s\p{Cc}]/u.test(name) ? name : undefined
  } catch {
    return undefined
  }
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
        user: machineUser(),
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
  io.log(`To register this machine, open:\n\n  ${registration.verificationUrl}\n\nand check that the page shows this machine's fingerprint:\n\n  ${identity.fingerprint}\n`)
  while (now() < registration.expiresAtMs) {
    await io.sleep(registration.pollIntervalMs)
    // A failed poll (a network hiccup) is retried at the next interval.
    const poll = await request(`${input.cloudUrl}/v1/machines/registrations/${encodeURIComponent(registration.registrationId)}/poll`, { method: 'POST' }).catch(() => null)
    if (!poll?.ok) continue
    const result = machineRegistrationPollResponseSchema.parse(await poll.json())
    if (result.status === 'approved') {
      // The account and keys may be missing from an older cloud: the next heartbeat brings them.
      writeMachineRecord(
        {
          machineId: result.machineId,
          cloudUrl: input.cloudUrl,
          registeredAtMs: now(),
          ...(result.accountId ? { accountId: result.accountId } : {}),
          ...(result.grantKeys ? { grantKeys: result.grantKeys } : {}),
        },
        input.dir,
      )
      io.log(`Registered as ${result.machineId}.`)
      return 0
    }
    if (result.status === 'expired') break
  }
  io.error('The registration code expired. Run cotta register again.')
  return 1
}

/** Where apps can reach this daemon directly, with the certificate they pin and the interface (see direct-listener). */
export type DirectAddress = { url: string; certificateFingerprint: string; interface: string; addedAtMs: number }

/** Interfaces the account asked this machine to stop listening on (see DirectListener.removeListeners). */
export type ListenerRemovals = (requests: ReadonlyArray<{ interface: string; requestedAtMs: number }>) => void
/** Updates the account asks this machine for: whether it can (reported in heartbeats), and who carries them out. */
export type CloudUpdates = { updatable: () => boolean; request: (update: { version: string; requestedAtMs: number }) => void }

/** One signed heartbeat. Returns the HTTP status (0 when the cloud could not be reached). */
export async function sendHeartbeat(input: {
  identity: MachineIdentity
  record: MachineRecord
  version: string
  addresses?: () => DirectAddress[]
  removeListeners?: ListenerRemovals
  updates?: CloudUpdates
  fetch?: typeof fetch
  now?: () => number
  /** Where the machine record lives (tests). */
  dir?: string
}): Promise<number> {
  const addresses = input.addresses?.() ?? []
  // Sent only when there are some, so a machine without direct connections sends what any cloud version accepts.
  const body: MachineHeartbeatRequest = {
    timestampMs: (input.now ?? Date.now)(),
    version: input.version,
    platform: machinePlatform(),
    user: machineUser(),
    name: machineHostname(),
    updatable: input.updates?.updatable() ?? false,
    ...(addresses.length ? { addresses } : {}),
  }
  return postHeartbeat(input, body)
}

/**
 * Keeps the machine record in step with what the cloud says: the account and its trust in a reply, and a machine the
 * cloud no longer knows (removed from the account) loses its registration, so no app of that account gets in.
 */
function applyHeartbeatReply(record: MachineRecord, status: number, reply: unknown, dir?: string, removeListeners?: ListenerRemovals, updates?: CloudUpdates): void {
  if (status === 404) {
    if ((reply as { error?: unknown } | null)?.error !== 'machine_not_registered') return
    // Only the registration the heartbeat was for: a newer one (registered again meanwhile) stays.
    if (readMachineRecord(dir)?.machineId === record.machineId) rmSync(machineRecordPath(dir), { force: true })
    return
  }
  if (status !== 200) return
  const parsed = machineHeartbeatResponseSchema.safeParse(reply)
  if (parsed.success && parsed.data.removeListeners?.length) removeListeners?.(parsed.data.removeListeners)
  if (parsed.success && parsed.data.update) updates?.request(parsed.data.update)
  if (!parsed.success || !parsed.data.accountId || !parsed.data.grantKeys) return
  const next: MachineRecord = { ...record, accountId: parsed.data.accountId, grantKeys: parsed.data.grantKeys, grantRevocations: parsed.data.grantRevocations ?? [] }
  if (JSON.stringify(next) === JSON.stringify(record)) return
  if (readMachineRecord(dir)?.machineId !== record.machineId) return
  writeMachineRecord(next, dir)
}

async function postHeartbeat(
  input: { identity: MachineIdentity; record: MachineRecord; removeListeners?: ListenerRemovals; updates?: CloudUpdates; fetch?: typeof fetch; dir?: string },
  body: MachineHeartbeatRequest,
): Promise<number> {
  const text = JSON.stringify(body)
  const signature = input.identity.sign(Buffer.from(machineHeartbeatMessage(input.record.machineId, createHash('sha256').update(text).digest('hex')))).toString('base64url')
  try {
    const response = await (input.fetch ?? fetch)(`${input.record.cloudUrl}/v1/machines/${encodeURIComponent(input.record.machineId)}/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [MACHINE_HEARTBEAT_SIGNATURE_HEADER]: signature },
      body: text,
      signal: AbortSignal.timeout(10_000),
    })
    applyHeartbeatReply(input.record, response.status, await response.json().catch(() => null), input.dir, input.removeListeners, input.updates)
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
  removeListeners?: ListenerRemovals
  updates?: CloudUpdates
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
    else if (status === 404) log('This machine is no longer on a Cotta account; no app can use it until it is registered again (cotta register).')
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
  // Out of turn, when something the cloud shows changed (the direct address moved) and should not wait a minute.
  return Object.assign(stop, { beatNow: () => (stopped ? Promise.resolve() : beat()) })
}
