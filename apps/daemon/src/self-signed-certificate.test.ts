import { X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:tls'
import { describe, expect, it } from 'vitest'
import { certificateFingerprint, createSelfSignedCertificate } from './self-signed-certificate.js'

describe('createSelfSignedCertificate', () => {
  it('makes a certificate X.509 parsers accept, matching its key and its fingerprint', () => {
    const generated = createSelfSignedCertificate({ commonName: 'tw' })
    const certificate = new X509Certificate(generated.certificatePem)

    expect(certificate.subject).toBe('CN=tw')
    expect(certificate.issuer).toBe('CN=tw')
    expect(certificate.verify(certificate.publicKey)).toBe(true)
    expect(certificate.validTo).toContain('9999')
    expect(certificateFingerprint(certificate.raw)).toBe(generated.fingerprint)
    expect(generated.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('serves TLS, and a client sees the same fingerprint it can pin', async () => {
    const generated = createSelfSignedCertificate()
    const server = createServer({ key: generated.keyPem, cert: generated.certificatePem }, (_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const seen = await new Promise<string>((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
          resolve(certificateFingerprint(socket.getPeerCertificate().raw))
          socket.end()
        })
        socket.on('error', reject)
      })
      expect(seen).toBe(generated.fingerprint)
    } finally {
      server.close()
    }
  })

  it('makes a different key and certificate each time', () => {
    expect(createSelfSignedCertificate().fingerprint).not.toBe(createSelfSignedCertificate().fingerprint)
  })
})
