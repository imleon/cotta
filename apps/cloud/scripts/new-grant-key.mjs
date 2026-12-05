// Prints a new grant-signing key for the `ACCESS_GRANT_KEYS` secret: an Ed25519 private JWK with a key id.
// The secret is a JSON array, newest (signing) key first; keep the previous key after it while its grants may live (12 h).
import { generateKeyPairSync, randomBytes } from 'node:crypto'

const { privateKey } = generateKeyPairSync('ed25519')
const jwk = privateKey.export({ format: 'jwk' })
console.log(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, kid: `g${randomBytes(6).toString('base64url')}`, x: jwk.x, d: jwk.d }))
