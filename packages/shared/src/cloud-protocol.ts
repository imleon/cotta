import { z } from 'zod'

/**
 * Daemon ↔ cloud control-plane contract (stage 2: registration, heartbeat, machine directory). The daemon proves it
 * holds its machine key by signing these domain-separated messages with Ed25519; the cloud verifies them against the
 * public key bound at registration. Signatures and keys are base64url; public keys are the raw 32 bytes.
 */

/** How far a signed timestamp may drift from the verifier's clock. */
export const CLOUD_SIGNATURE_MAX_SKEW_MS = 5 * 60 * 1000
/** A machine counts as online while its last heartbeat is younger than this (heartbeats are sent every minute). */
export const MACHINE_ONLINE_WINDOW_MS = 150 * 1000
export const MACHINE_HEARTBEAT_INTERVAL_MS = 60 * 1000
export const MACHINE_HEARTBEAT_SIGNATURE_HEADER = 'Cotta-Signature'

export function machineRegistrationMessage(publicKey: string, timestampMs: number): string {
  return `cotta-machine-registration:v1\n${publicKey}\n${timestampMs}`
}

/** Signed over the exact request body bytes (as their SHA-256 hex digest), so nothing in the body can be swapped. */
export function machineHeartbeatMessage(machineId: string, bodySha256Hex: string): string {
  return `cotta-machine-heartbeat:v1\n${machineId}\n${bodySha256Hex}`
}

const base64UrlKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const base64UrlSignature = z.string().regex(/^[A-Za-z0-9_-]{86}$/)
const machineName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((name) => !/\p{Cc}/u.test(name), 'control characters are not allowed')
const platform = z.enum(['darwin', 'linux'])

export const machineRegistrationRequestSchema = z.strictObject({
  publicKey: base64UrlKey,
  name: machineName,
  platform,
  timestampMs: z.number().int().nonnegative(),
  signature: base64UrlSignature,
})
export type MachineRegistrationRequest = z.infer<typeof machineRegistrationRequestSchema>

export const machineRegistrationResponseSchema = z.object({
  registrationId: z.string(),
  userCode: z.string(),
  verificationUrl: z.string(),
  expiresAtMs: z.number(),
  pollIntervalMs: z.number(),
})
export type MachineRegistrationResponse = z.infer<typeof machineRegistrationResponseSchema>

/**
 * Account access grants (docs/next-generation/machine-lifecycle.md): machines trust the account, not single apps. The
 * cloud signs a short-lived grant saying a client key belongs to an account; a machine of that account verifies it
 * against the cloud's grant keys (learned at registration, refreshed by heartbeats) and lets the client in once it also
 * signs the machine's challenge with that key, so a grant is useless without the client's private key.
 *
 * A grant travels as `<payload>.<signature>`: the base64url JSON payload, and the cloud's Ed25519 signature over
 * `accessGrantMessage(payload)`, both base64url.
 */
export const ACCESS_GRANT_TTL_MS = 12 * 60 * 60 * 1000

export const grantKeySchema = z.strictObject({ kid: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/), publicKey: base64UrlKey })
/** One of the cloud's grant-signing public keys; machines accept a grant signed by any key in the current set. */
export type GrantKey = z.infer<typeof grantKeySchema>

export const accessGrantPayloadSchema = z.strictObject({
  v: z.literal(1),
  kid: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
  accountId: z.string().min(1).max(64),
  clientId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  clientPublicKey: base64UrlKey,
  issuedAtMs: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().nonnegative(),
})
export type AccessGrantPayload = z.infer<typeof accessGrantPayloadSchema>

/** The bytes the cloud signs: domain-separated, over the payload exactly as encoded. */
export function accessGrantMessage(encodedPayload: string): string {
  return `cotta-access-grant:v1\n${encodedPayload}`
}

/** Splits a grant into its encoded payload and signature; null when it isn't shaped like one. */
export function splitAccessGrant(grant: string): { encodedPayload: string; signature: string } | null {
  const match = /^([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{86})$/.exec(grant)
  return match ? { encodedPayload: match[1] as string, signature: match[2] as string } : null
}

export const accessGrantRequestSchema = z.strictObject({ clientPublicKey: base64UrlKey })
export const accessGrantResponseSchema = z.object({ grant: z.string(), expiresAtMs: z.number() })
export type AccessGrantResponse = z.infer<typeof accessGrantResponseSchema>

/** An app revoked from the account: its grants issued at or before `revokedAtMs` no longer open sessions. */
export const grantRevocationSchema = z.strictObject({ clientId: z.string().regex(/^[A-Za-z0-9_-]{43}$/), revokedAtMs: z.number().int().nonnegative() })
export type GrantRevocation = z.infer<typeof grantRevocationSchema>
export const MAX_GRANT_REVOCATIONS = 100

export const machineRegistrationPollResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('expired') }),
  z.object({
    status: z.literal('approved'),
    machineId: z.string(),
    /** The account the machine now belongs to, and the keys its grants are signed with (absent from older clouds). */
    accountId: z.string().optional(),
    grantKeys: z.array(grantKeySchema).max(8).optional(),
  }),
])
export type MachineRegistrationPollResponse = z.infer<typeof machineRegistrationPollResponseSchema>

const interfaceName = z.string().min(1).max(64)

/**
 * Where a machine's direct listener can be reached, and the certificate clients pin. A machine listens on several
 * network interfaces (one address each, all with the same certificate); `interface` names it, and `addedAtMs` says when
 * it was added there, so a removal asked for before a re-add does not take the new one away. Both are absent from
 * daemons before multi-interface listening.
 */
export const machineAddressSchema = z.strictObject({
  url: z.string().regex(/^https:\/\/[^/\s]{1,260}$/),
  certificateFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  interface: interfaceName.optional(),
  addedAtMs: z.number().int().nonnegative().optional(),
})
export type MachineAddress = z.infer<typeof machineAddressSchema>

/** A client key's id, as daemons and apps compute it: base64url(SHA-256(raw Ed25519 public key)). */
export const clientIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

/**
 * A client a machine trusts (or once trusted), as the machine reports it with its heartbeat: metadata only, never a
 * token. The cloud shows it in the machine's authorization view; only the machine decides who it trusts.
 */
export const reportedClientSchema = z.strictObject({
  clientId: clientIdSchema,
  name: z.string().min(1).max(100),
  fingerprint: z.string().min(1).max(100),
  approvedAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
})
export type ReportedClient = z.infer<typeof reportedClientSchema>
/** The most clients one heartbeat reports (the newest first). */
export const MAX_REPORTED_CLIENTS = 100

export const machineHeartbeatRequestSchema = z.strictObject({
  timestampMs: z.number().int().nonnegative(),
  version: z.string().min(1).max(64),
  platform,
  /** Absent when the machine has no direct listener. */
  addresses: z.array(machineAddressSchema).max(8).optional(),
  /** The network interface the direct listener is on (`en0`, `tailscale0`); with `addresses` only. */
  directInterface: z.string().min(1).max(64).optional(),
  /** The clients this machine trusts or has revoked; absent from daemons before Cloud P1. */
  clients: z.array(reportedClientSchema).max(MAX_REPORTED_CLIENTS).optional(),
})
export type MachineHeartbeatRequest = z.infer<typeof machineHeartbeatRequestSchema>

export const machineHeartbeatResponseSchema = z.object({
  ok: z.literal(true),
  serverTimeMs: z.number(),
  /**
   * Clients this machine should stop trusting: revoked from the account, for this machine or all of its machines. Only
   * ever narrows access; sent while the machine still reports the client as trusted.
   */
  revokeClients: z.array(clientIdSchema).max(MAX_REPORTED_CLIENTS).optional(),
  /** The account this machine belongs to now (absent from older clouds). */
  accountId: z.string().optional(),
  /** The current grant-signing keys: a grant signed by any other key is refused. */
  grantKeys: z.array(grantKeySchema).max(8).optional(),
  /** Apps revoked from the account recently enough that grants issued before it may still be unexpired. */
  grantRevocations: z.array(grantRevocationSchema).max(MAX_GRANT_REVOCATIONS).optional(),
  /** Interfaces to stop listening on, as the account asked: only those added there at or before `requestedAtMs`. */
  removeListeners: z
    .array(z.strictObject({ interface: interfaceName, requestedAtMs: z.number().int().nonnegative() }))
    .max(16)
    .optional(),
})
export type MachineHeartbeatResponse = z.infer<typeof machineHeartbeatResponseSchema>

export const cloudMachineSchema = z.object({
  machineId: z.string(),
  name: z.string(),
  platform,
  fingerprint: z.string(),
  version: z.string().nullable(),
  registeredAtMs: z.number(),
  lastSeenAtMs: z.number().nullable(),
  online: z.boolean(),
  /**
   * From the machine's latest heartbeat; empty when it has no direct listener. `removing`: the account asked the machine
   * to stop listening there and it has not yet: apps should not use it.
   */
  addresses: z.array(machineAddressSchema.extend({ removing: z.boolean().default(false) })).default([]),
  /** The network interface those addresses are on; null when unknown (no listener, or a daemon that doesn't say). */
  directInterface: z.string().nullable().default(null),
  /** Its daemon is older than the newest Cotta release (a hint: updating is done from a client, never by the cloud). */
  updateAvailable: z.boolean().default(false),
})
export type CloudMachine = z.infer<typeof cloudMachineSchema>

/** Release versions in order (`0.2.0-alpha.6` < `0.2.0-alpha.7` < `0.2.0`); negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const parse = (version: string) => {
    const [core = '', pre] = version.split('-', 2)
    return { core: core.split('.').map(Number), pre: pre?.split('.') ?? null }
  }
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (difference) return difference
  }
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index]
    const y = right.pre[index]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    const difference = numeric ? Number(x) - Number(y) : x.localeCompare(y)
    if (difference) return difference
  }
  return 0
}

/** A client in a machine's authorization view on the web: as the machine last reported it, and any revocation still on its way. */
export const machineClientSchema = reportedClientSchema.extend({ revocationPending: z.boolean() })
export type MachineClient = z.infer<typeof machineClientSchema>

/**
 * Desktop app sign-in (stage 5): the app opens `/v1/auth/github/login?client=app&redirect=<loopback>&state=…&challenge=…`
 * in the system browser; after GitHub the cloud sends the browser back to the app's loopback callback with a one-time
 * code, which the app exchanges (with the PKCE verifier) for a bearer token. The token is revocable on the web.
 */
export const APP_LOGIN_CALLBACK_PATH = '/callback'
const appLoginToken = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)

export const appLoginExchangeRequestSchema = z.strictObject({
  code: appLoginToken,
  /** PKCE (RFC 7636, S256): the challenge was base64url(SHA-256(verifier)). */
  codeVerifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  /** Shown on the web where the user can revoke this app's access. */
  name: machineName,
  /**
   * The app's client key id, the one machines trust it by: revoking the app everywhere also revokes this key on every
   * machine of the account. Unproven (it only ever narrows access, within this account).
   */
  clientId: clientIdSchema.optional(),
})
export type AppLoginExchangeRequest = z.infer<typeof appLoginExchangeRequestSchema>

export const appLoginExchangeResponseSchema = z.object({ token: z.string(), expiresAtMs: z.number(), account: z.object({ githubLogin: z.string() }) })
export type AppLoginExchangeResponse = z.infer<typeof appLoginExchangeResponseSchema>

export const appLoginQuerySchema = z.object({ state: appLoginToken, challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })

export const accountSessionResponseSchema = z.object({ account: z.object({ githubLogin: z.string() }) })

/** How an app reaches a machine: on the Mac it runs on, over SSH, or directly. */
export const connectionViaSchema = z.enum(['local', 'ssh', 'direct'])
export type ConnectionVia = z.infer<typeof connectionViaSchema>

/** What an app reports: every machine of the account it is set up to reach, and whether it is connected now. */
export const appConnectionsRequestSchema = z.strictObject({
  connections: z.array(z.strictObject({ machineId: z.string().min(1).max(64), via: connectionViaSchema, connected: z.boolean() })).max(100),
})
export type AppConnectionsRequest = z.infer<typeof appConnectionsRequestSchema>

/** One of an app's connections, as listed. `connected` is false once the app stops reporting (it quit, or went away). */
export const appConnectionSchema = z.object({
  machineId: z.string(),
  via: connectionViaSchema,
  connected: z.boolean(),
  lastConnectedAtMs: z.number().nullable(),
  reportedAtMs: z.number(),
})
export type AppConnection = z.infer<typeof appConnectionSchema>

export const appSessionSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Its client key id, when the app gave one at sign-in. */
  clientId: z.string().nullable(),
  createdAtMs: z.number(),
  lastUsedAtMs: z.number().nullable(),
  current: z.boolean(),
  /** How it reaches the account's machines; empty for an app that doesn't report them. */
  connections: z.array(appConnectionSchema).default([]),
})
export type AppSession = z.infer<typeof appSessionSchema>

/** A browser signed in to the console; listed and signed out from Account & Security. */
export const browserSessionSchema = z.object({ id: z.string(), name: z.string(), createdAtMs: z.number(), lastUsedAtMs: z.number().nullable(), current: z.boolean() })
export type BrowserSession = z.infer<typeof browserSessionSchema>

export const machineRenameRequestSchema = z.strictObject({ name: machineName })

/** A loopback `http://127.0.0.1:<port>/callback` (or `[::1]`), the only place an app login may return to. */
export function isLoopbackCallback(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]') &&
    url.port !== '' &&
    url.pathname === APP_LOGIN_CALLBACK_PATH &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  )
}
