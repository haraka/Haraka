import assert from 'node:assert/strict'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import tls from 'node:tls'
import { selfSignedCertificate } from '../../src/onboard/acme/index.ts'

/** A real TLS handshake: the client trusts only `cert` and checks the server name against it. */
async function handshake(
  key: string,
  cert: string,
  servername: string,
  maxVersion?: tls.SecureVersion,
): Promise<string> {
  const server = tls.createServer({ key, cert }, (socket) => socket.end('hello'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    return await new Promise<string>((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port,
        ca: cert,
        servername,
        ...(maxVersion ? { maxVersion } : {}),
      })
      let data = ''
      socket.setEncoding('utf8')
      socket.on('data', (c: string) => {
        data += c
      })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })
  } finally {
    server.close()
  }
}

describe('selfSignedCertificate', () => {
  for (const algorithm of ['ec', 'rsa'] as const) {
    it(`${algorithm}: Node's tls accepts it for every name`, async () => {
      const { key, cert } = selfSignedCertificate(['mail.example.com', 'example.com'], { algorithm })
      assert.equal(await handshake(key, cert, 'mail.example.com'), 'hello')
      assert.equal(await handshake(key, cert, 'example.com', 'TLSv1.2'), 'hello')
      await assert.rejects(handshake(key, cert, 'other.example'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
      const x = new X509Certificate(cert)
      assert.equal(x.subject, 'CN=mail.example.com')
      assert.equal(x.issuer, x.subject)
      assert.equal(x.ca, false)
      assert.deepEqual(x.keyUsage, ['1.3.6.1.5.5.7.3.1'])
      assert.equal(x.subjectAltName, 'DNS:mail.example.com, DNS:example.com')
      assert.ok(x.verify(x.publicKey))
      assert.ok(x.checkPrivateKey(createPrivateKey(key)))
      assert.equal(x.publicKey.asymmetricKeyType, algorithm)
      assert.match(key, /^-----BEGIN PRIVATE KEY-----/)
    })
  }

  it('is valid from an hour ago for `days` (default 365), with a random serial', () => {
    const now = Date.UTC(2026, 0, 1)
    const a = new X509Certificate(selfSignedCertificate(['a.example'], { now }).cert)
    assert.equal(Date.parse(a.validFrom), now - 3_600_000)
    assert.equal(Date.parse(a.validTo), now + 365 * 86_400_000)
    const b = new X509Certificate(selfSignedCertificate(['a.example'], { now, days: 7 }).cert)
    assert.equal(Date.parse(b.validTo), now + 7 * 86_400_000)
    assert.notEqual(a.serialNumber, b.serialNumber)
    assert.throws(() => selfSignedCertificate([]), /at least one name/)
  })
})
