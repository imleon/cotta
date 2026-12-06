import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { ACCESS_GRANT_TTL_MS, type AccessGrantPayload, accessGrantMessage } from '@cotta/shared/cloud-protocol'
import { clientAuthMessage } from './client-auth.js'
import type { AccountTrust } from './cloud-registration.js'
import { keyId, rawPublicKey } from './machine-identity.js'

export type TestClientKey = { privateKey: KeyObject; publicKey: string; clientId: string }

/** An app's client key, as Desktop keeps one. */
export function clientKey(): TestClientKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = rawPublicKey(publicKey)
  return { privateKey, publicKey: raw, clientId: keyId(raw) }
}

/**
 * A stand-in for the cloud's grant signing: its key set as a machine learns it, and grants for an account's apps signed
 * the way the cloud signs them (apps/cloud/src/grants.ts).
 */
export function testCloud(accountId = 'acct_test', kid = 'g1') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const trust: AccountTrust = { accountId, grantKeys: [{ kid, publicKey: rawPublicKey(publicKey) }], grantRevocations: [] }
  const grant = (key: TestClientKey, options: Partial<Omit<AccessGrantPayload, 'v'>> & { now?: number; signingKey?: KeyObject } = {}): string => {
    const issuedAtMs = options.issuedAtMs ?? options.now ?? Date.now()
    const payload: AccessGrantPayload = {
      v: 1,
      kid: options.kid ?? kid,
      accountId: options.accountId ?? accountId,
      clientId: options.clientId ?? key.clientId,
      clientPublicKey: options.clientPublicKey ?? key.publicKey,
      issuedAtMs,
      expiresAtMs: options.expiresAtMs ?? issuedAtMs + ACCESS_GRANT_TTL_MS,
    }
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return `${encoded}.${sign(null, Buffer.from(accessGrantMessage(encoded)), options.signingKey ?? privateKey).toString('base64url')}`
  }
  return { trust, grant }
}

/** The app's signature over a machine's challenge. */
export function signChallenge(key: TestClientKey, machineFingerprint: string, nonce: string): string {
  return sign(null, clientAuthMessage(machineFingerprint, key.clientId, nonce), key.privateKey).toString('base64url')
}
