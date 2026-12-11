import assert from 'node:assert/strict'
import { createPublicKey, verify, X509Certificate } from 'node:crypto'
import { describe, it } from 'node:test'
import { createTestCa } from '../../../../../conformance/admin/acme/ca.ts'
import { at, children, oidString, read } from '../../../../../conformance/admin/acme/der-read.ts'
import { parseCsr } from '../../../../../conformance/admin/acme/server.ts'
import {
  AcmeProblemError,
  boolean,
  buildCsr,
  contextPrimitive,
  exportAccountJwk,
  generateAccountKey,
  generateCertKey,
  importAccountJwk,
  integer,
  jwkThumbprint,
  keyAuthorization,
  nul,
  octetString,
  oid,
  parseRetryAfter,
  sequence,
  set,
  signJws,
  time,
  tlv,
  toPem,
  utf8String,
} from '../../src/onboard/acme/index.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('acme DER writer (X.690)', () => {
  it('encodes INTEGERs minimally with a sign byte', () => {
    assert.equal(hex(integer(0)), '020100')
    assert.equal(hex(integer(127)), '02017f')
    assert.equal(hex(integer(128)), '02020080')
    assert.equal(hex(integer(256n)), '02020100')
    assert.equal(hex(integer(Uint8Array.of(0, 0, 0x7f))), '02017f')
    assert.equal(hex(integer(Uint8Array.of(0xff))), '020200ff')
    assert.equal(hex(integer(Uint8Array.of(0, 0))), '020100')
    assert.equal(hex(integer(new Uint8Array(0))), '020100')
  })

  it('uses long-form lengths past 127 bytes', () => {
    assert.equal(hex(octetString(new Uint8Array(200))).slice(0, 6), '0481c8')
    assert.equal(hex(octetString(new Uint8Array(300))).slice(0, 8), '0482012c')
  })

  it('encodes OIDs, BOOLEAN, NULL, strings and context tags', () => {
    assert.equal(hex(oid('1.2.840.113549.1.1.11')), '06092a864886f70d01010b')
    assert.equal(hex(oid('2.5.29.17')), '0603551d11')
    assert.equal(hex(boolean(true)), '0101ff')
    assert.equal(hex(boolean(false)), '010100')
    assert.equal(hex(nul()), '0500')
    assert.equal(hex(utf8String('é')), '0c02c3a9')
    assert.equal(hex(contextPrimitive(2, Buffer.from('a'))), '820161')
    assert.equal(hex(tlv(0x30)), '3000')
  })

  it('sorts SET OF members by encoding', () => {
    assert.equal(hex(set(integer(2), integer(1))), '3106020101020102')
    assert.equal(hex(sequence(integer(2), integer(1))), '3006020102020101')
  })

  it('writes UTCTime through 2049 and GeneralizedTime from 2050 (RFC 5280 §4.1.2.5)', () => {
    assert.equal(
      Buffer.from(time(Date.UTC(2049, 11, 31, 23, 59, 59)))
        .subarray(2)
        .toString(),
      '491231235959Z',
    )
    assert.equal(time(Date.UTC(2049, 0, 1))[0], 0x17)
    const g = time(Date.UTC(2050, 0, 2, 3, 4, 5))
    assert.equal(g[0], 0x18)
    assert.equal(Buffer.from(g).subarray(2).toString(), '20500102030405Z')
  })

  it('round-trips through the test reader', () => {
    const der = sequence(oid('1.3.6.1.4.1.311.21.20'), octetString(new Uint8Array(300)))
    const [o, s] = children(read(der))
    assert.equal(oidString(o as never), '1.3.6.1.4.1.311.21.20')
    assert.equal(s?.value.length, 300)
    assert.throws(() => read(Uint8Array.of(0x30)), /truncated/)
    assert.throws(() => read(Uint8Array.of(0x30, 5, 1)), /past the end/)
    assert.throws(() => read(Uint8Array.of(0x30, 0x82, 1)), /past the end/)
    assert.throws(() => at([], 0), /element 0 missing/)
  })
})

describe('acme CSR (RFC 2986)', () => {
  for (const type of ['ecdsa-p256', 'rsa-2048'] as const) {
    it(`builds a verifiable ${type} request with every name in the SAN and CN = first name`, () => {
      const key = generateCertKey(type)
      const csr = parseCsr(buildCsr(['mail.example.com', 'example.com'], key))
      assert.equal(csr.cn, 'mail.example.com')
      assert.deepEqual(csr.names, ['mail.example.com', 'example.com'])
      assert.equal(csr.key.asymmetricKeyType, type === 'rsa-2048' ? 'rsa' : 'ec')
    })
  }

  it('defaults to P-256 and refuses an empty name list', () => {
    assert.equal(generateCertKey().asymmetricKeyDetails?.namedCurve, 'prime256v1')
    assert.throws(() => buildCsr([], generateCertKey()), /at least one name/)
  })

  it('a tampered request fails verification', () => {
    const der = Buffer.from(buildCsr(['a.example'], generateCertKey()))
    const at = der.indexOf(Buffer.from('a.example'))
    der[at] = 'b'.charCodeAt(0)
    assert.throws(() => parseCsr(der), /does not verify/)
  })
})

describe('acme test CA (reuses the DER writer for TBSCertificate)', () => {
  it('issues a leaf that node:crypto parses and verifies against the CA', () => {
    const ca = createTestCa('Unit CA')
    assert.equal(ca.certificate.ca, true)
    assert.ok(ca.certificate.verify(ca.certificate.publicKey))
    const key = generateCertKey()
    const leaf = new X509Certificate(
      ca.issue(key, ['a.example', 'b.example'], Date.UTC(2026, 0, 1), Date.UTC(2051, 0, 1)),
    )
    assert.ok(leaf.verify(ca.certificate.publicKey))
    assert.ok(leaf.checkIssued(ca.certificate))
    assert.ok(leaf.checkPrivateKey(key))
    assert.equal(leaf.subjectAltName, 'DNS:a.example, DNS:b.example')
    assert.equal(Date.parse(leaf.validTo), Date.UTC(2051, 0, 1))
    assert.equal(leaf.ca, false)
    assert.match(toPem(Uint8Array.of(1, 2), 'X'), /^-----BEGIN X-----\nAQI=\n-----END X-----\n$/)
  })
})

describe('acme JWS (RFC 7515 / 7638 / 8555 §6.2)', () => {
  it('thumbprints the canonical members only', () => {
    const key = generateAccountKey()
    assert.equal(key.thumbprint, jwkThumbprint({ ...key.jwk }))
    assert.match(key.thumbprint, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(keyAuthorization('tok', key), `tok.${key.thumbprint}`)
  })

  it('round-trips the account JWK file', () => {
    const key = generateAccountKey()
    const again = importAccountJwk(exportAccountJwk(key))
    assert.deepEqual(again.jwk, key.jwk)
    assert.equal(JSON.parse(exportAccountJwk(key)).d.length, 43)
  })

  it('refuses a non-P-256 account key', () => {
    const rsa = generateCertKey('rsa-2048')
    assert.throws(() => importAccountJwk(JSON.stringify(rsa.export({ format: 'jwk' }))), /EC P-256/)
  })

  it('signs a flattened JWS with raw R||S that verifies, and POST-as-GET has an empty payload', () => {
    const key = generateAccountKey()
    const jws = signJws(key, { kid: 'https://ca/acct/1', nonce: 'n', url: 'https://ca/x' }, { a: 1 })
    const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString())
    assert.deepEqual(header, { alg: 'ES256', kid: 'https://ca/acct/1', nonce: 'n', url: 'https://ca/x' })
    const sig = Buffer.from(jws.signature, 'base64url')
    assert.equal(sig.length, 64)
    const pub = createPublicKey({ key: key.jwk as never, format: 'jwk' })
    assert.ok(
      verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key: pub, dsaEncoding: 'ieee-p1363' }, sig),
    )
    assert.equal(signJws(key, { jwk: key.jwk, nonce: 'n', url: 'u' }, null).payload, '')
  })
})

describe('acme errors', () => {
  it('formats problem documents with and without detail and subproblem identifiers', () => {
    assert.equal(new AcmeProblemError({ type: 'urn:x' }, 400).message, 'urn:x')
    const e = new AcmeProblemError({ type: 'urn:x', detail: 'd', subproblems: [{ type: 'urn:y' }] }, 400)
    assert.equal(e.message, 'urn:x: d (?: urn:y)')
    assert.equal(e.retryAfterMs, undefined)
    assert.equal(e.name, 'AcmeProblemError')
  })
})

describe('acme Retry-After (RFC 9110 §10.2.3)', () => {
  it('reads delay-seconds and HTTP-dates', () => {
    const now = Date.UTC(2026, 0, 1)
    assert.equal(parseRetryAfter(null, now), undefined)
    assert.equal(parseRetryAfter(' 7 ', now), 7000)
    assert.equal(parseRetryAfter(new Date(now + 5000).toUTCString(), now), 5000)
    assert.equal(parseRetryAfter(new Date(now - 5000).toUTCString(), now), 0)
    assert.equal(parseRetryAfter('soon', now), undefined)
  })
})
