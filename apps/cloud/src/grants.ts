import { type AccessGrantPayload, accessGrantMessage, type GrantKey, grantKeySchema } from '@cotta/shared/cloud-protocol'
import { z } from 'zod'

/** One grant-signing key as the `ACCESS_GRANT_KEYS` secret holds it: an Ed25519 private JWK with its key id. */
const signingJwkSchema = z.object({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  kid: grantKeySchema.shape.kid,
  x: grantKeySchema.shape.publicKey,
  d: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

/** Signs account access grants. The first key signs; every key is published, so a retiring key's grants still verify. */
export type GrantSigner = {
  keys(): GrantKey[]
  sign(payload: Omit<AccessGrantPayload, 'v' | 'kid'>): Promise<string>
}

function base64UrlJson(value: unknown): string {
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/**
 * The signer for the `ACCESS_GRANT_KEYS` secret (a JSON array of private JWKs, newest first; `npm run grant-key`
 * makes one). Null when the secret is unset: the cloud then issues no grants.
 */
export async function createGrantSigner(secret: string | undefined): Promise<GrantSigner | null> {
  if (!secret) return null
  const jwks = z.array(signingJwkSchema).min(1).max(8).parse(JSON.parse(secret))
  const [active] = jwks
  if (!active) return null
  const privateKey = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: active.x, d: active.d }, { name: 'Ed25519' }, false, ['sign'])
  const keys = jwks.map((jwk) => ({ kid: jwk.kid, publicKey: jwk.x }))
  return {
    keys: () => keys,
    async sign(payload) {
      const encoded = base64UrlJson({ v: 1, kid: active.kid, ...payload } satisfies AccessGrantPayload)
      const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(accessGrantMessage(encoded))))
      return `${encoded}.${base64Url(signature)}`
    },
  }
}
