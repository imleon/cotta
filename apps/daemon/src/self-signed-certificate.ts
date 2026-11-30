import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'

/**
 * A self-signed TLS certificate for the direct listener. Clients pin it by fingerprint (paired through the one-time code
 * the user carries to the machine), so it needs no CA, host name or extensions: a minimal X.509 v1 certificate over an
 * ECDSA P-256 key, which every TLS stack accepts. Node has no API to create certificates, hence the few DER helpers.
 */
export type SelfSignedCertificate = { keyPem: string; certificatePem: string; fingerprint: string }

/** `sha256:` and the hex SHA-256 of the certificate's DER bytes, as a client computes from the peer certificate. */
export function certificateFingerprint(der: Buffer): string {
  return `sha256:${createHash('sha256').update(der).digest('hex')}`
}

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size])
  const bytes: number[] = []
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(content.length), content])
}

const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items))
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items))

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number)
  const bytes = [first * 40 + second]
  for (const arc of rest) {
    const chunk = [arc & 0x7f]
    for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80)
    bytes.push(...chunk)
  }
  return tlv(0x06, Buffer.from(bytes))
}

/** A positive INTEGER from unsigned bytes (a leading zero keeps the sign bit clear). */
function positiveInteger(bytes: Buffer): Buffer {
  return tlv(0x02, (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes)
}

function utcTime(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, '').slice(2, 14)
  return tlv(0x17, Buffer.from(`${text}Z`, 'ascii'))
}

function name(commonName: string): Buffer {
  return sequence(set(sequence(oid('2.5.4.3'), tlv(0x0c, Buffer.from(commonName, 'utf8')))))
}

const ECDSA_WITH_SHA256 = sequence(oid('1.2.840.10045.4.3.2'))
// RFC 5280 §4.1.2.5: a certificate with no well-defined expiration. Pinning, not expiry, decides trust.
const NO_EXPIRATION = tlv(0x18, Buffer.from('99991231235959Z', 'ascii'))

function pem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

export function createSelfSignedCertificate(options: { commonName?: string; now?: Date } = {}): SelfSignedCertificate {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const subject = name(options.commonName ?? 'Cotta daemon')
  const notBefore = new Date((options.now ?? new Date()).getTime() - 24 * 60 * 60 * 1000)
  const tbs = sequence(positiveInteger(randomBytes(16)), ECDSA_WITH_SHA256, subject, sequence(utcTime(notBefore), NO_EXPIRATION), subject, publicKey.export({ type: 'spki', format: 'der' }))
  const signature = sign('sha256', tbs, privateKey)
  const certificate = sequence(tbs, ECDSA_WITH_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])))
  return {
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certificatePem: pem('CERTIFICATE', certificate),
    fingerprint: certificateFingerprint(certificate),
  }
}
