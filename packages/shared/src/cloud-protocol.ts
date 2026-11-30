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

export const machineRegistrationPollResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('approved'), machineId: z.string() }),
])
export type MachineRegistrationPollResponse = z.infer<typeof machineRegistrationPollResponseSchema>

/** Where a machine's direct listener can be reached, and the certificate clients pin (stage 5, direct connections). */
export const machineAddressSchema = z.strictObject({
  url: z.string().regex(/^https:\/\/[^/\s]{1,260}$/),
  certificateFingerprint: z.string().regex(/^sha256:[0-9a-f]{64}$/),
})
export type MachineAddress = z.infer<typeof machineAddressSchema>

export const machineHeartbeatRequestSchema = z.strictObject({
  timestampMs: z.number().int().nonnegative(),
  version: z.string().min(1).max(64),
  platform,
  /** Absent when the machine has no direct listener. */
  addresses: z.array(machineAddressSchema).max(8).optional(),
})
export type MachineHeartbeatRequest = z.infer<typeof machineHeartbeatRequestSchema>

export const machineHeartbeatResponseSchema = z.object({
  ok: z.literal(true),
  serverTimeMs: z.number(),
  /** The owner's account preferences (stage 4, step 5d); absent from older clouds. Parsed separately by the daemon. */
  accountPreferences: z.unknown().optional(),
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
  /** From the machine's latest heartbeat; empty when it has no direct listener. */
  addresses: z.array(machineAddressSchema).default([]),
})
export type CloudMachine = z.infer<typeof cloudMachineSchema>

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
})
export type AppLoginExchangeRequest = z.infer<typeof appLoginExchangeRequestSchema>

export const appLoginExchangeResponseSchema = z.object({ token: z.string(), expiresAtMs: z.number(), account: z.object({ githubLogin: z.string() }) })
export type AppLoginExchangeResponse = z.infer<typeof appLoginExchangeResponseSchema>

export const appLoginQuerySchema = z.object({ state: appLoginToken, challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })

export const accountSessionResponseSchema = z.object({ account: z.object({ githubLogin: z.string() }) })

export const appSessionSchema = z.object({ id: z.string(), name: z.string(), createdAtMs: z.number(), lastUsedAtMs: z.number().nullable(), current: z.boolean() })
export type AppSession = z.infer<typeof appSessionSchema>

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

/**
 * Account preferences (stage 4, step 5d): the user's defaults for new sessions, kept in the cloud per account and
 * synced to every app and machine. Every field is optional: one left out falls back to the machine's own setting.
 * The default permission can be anything but `bypassPermissions` — the cloud may not switch a machine to unrestricted
 * execution; bypass is only ever chosen per session, in the composer.
 */
export const ACCOUNT_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto'] as const
export const accountPreferencesSchema = z.strictObject({
  defaultModel: z.string().trim().min(1).max(200).optional(),
  defaultEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().optional(),
  useOneMillionContext: z.boolean().optional(),
  defaultPermissionMode: z.enum(ACCOUNT_PERMISSION_MODES).optional(),
  autoCompactPercent: z.number().int().min(1).max(100).nullable().optional(),
  timeZone: z.string().min(1).max(64).optional(),
})
export type AccountPreferences = z.infer<typeof accountPreferencesSchema>

/** The account's preferences and their version (0 before the first save); `updatedAtMs` null until then. */
export const accountPreferencesResponseSchema = z.object({ preferences: accountPreferencesSchema, version: z.number().int().nonnegative(), updatedAtMs: z.number().nullable() })
export type AccountPreferencesResponse = z.infer<typeof accountPreferencesResponseSchema>
