import { createHash, createPrivateKey, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** What protects the private key at rest: Electron's `safeStorage` (the macOS Keychain) in the app. */
export type SecretBox = { isAvailable(): Promise<boolean>; encrypt(plain: string): Promise<Buffer>; decrypt(sealed: Buffer): Promise<string> }

/**
 * Development only: the key in a 0600 file, unencrypted. An unsigned Electron (the one `npm run dev` runs) gets no
 * Keychain key, so `safeStorage` cannot encrypt there; a packaged app is signed and always uses the Keychain.
 */
export const developmentSecretBox: SecretBox = {
  isAvailable: async () => true,
  encrypt: async (plain) => Buffer.from(plain, 'utf8'),
  decrypt: async (sealed) => sealed.toString('utf8'),
}

/**
 * This app's key, the client half of the SSH-like trust model: the daemon keeps its public key as a trusted client
 * (`authorized_keys`), and the app proves possession by signing a challenge. The private key never leaves the main
 * process and is stored only encrypted.
 */
export type ClientIdentity = { publicKey: string; clientId: string; sign(message: string): string }

/** The raw public key, base64url — the form the daemon expects (a private key's JWK carries it as `x`). */
function rawPublicKey(privateKey: KeyObject): string {
  return (privateKey.export({ format: 'jwk' }) as { x: string }).x
}

/** The daemon's id for a client key: base64url SHA-256 of the raw public key (`keyId` on the daemon side). */
export function clientIdForKey(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url')
}

function identityFrom(privateKey: KeyObject): ClientIdentity {
  const publicKey = rawPublicKey(privateKey)
  return { publicKey, clientId: clientIdForKey(publicKey), sign: (message) => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url') }
}

export async function loadOrCreateClientIdentity(file: string, box: SecretBox): Promise<ClientIdentity> {
  if (!(await box.isAvailable())) throw new Error('Secure storage is unavailable, so Cotta cannot keep its key safe on this Mac.')
  if (existsSync(file)) return identityFrom(createPrivateKey(await box.decrypt(readFileSync(file))))
  const { privateKey } = generateKeyPairSync('ed25519')
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.tmp`
  let sealed: Buffer
  try {
    sealed = await box.encrypt(privateKey.export({ format: 'pem', type: 'pkcs8' }) as string)
  } catch {
    throw new Error('Secure storage could not encrypt this app’s key (the Keychain refused or has no key for Cotta). Allow Cotta in the Keychain prompt and retry.')
  }
  writeFileSync(temporary, sealed, { mode: 0o600 })
  renameSync(temporary, file)
  return identityFrom(privateKey)
}
