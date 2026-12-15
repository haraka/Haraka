import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { certificateDer, certInfo, readCertificates, verifyChain } from '../../src/webmail/smime/certs.ts'
import { generateKeyPairSync } from 'node:crypto'
import * as asn1js from 'asn1js'
import * as pkijs from 'pkijs'
import { cmsType, decrypt, encrypt, importPrivateKey, keyMatches, sign, verify } from '../../src/webmail/smime/cms.ts'
import { bytesOf } from '../../src/webmail/smime/mime.ts'
import { rsaDecrypt, rsaEncrypt, rsaPrivateKey, rsaPublicKey } from '../../src/webmail/smime/rsa.ts'
import { DAY, makeCa, makeUser, type TestCa, type TestUser } from './support/pki.ts'

let root: TestCa
let inter: TestCa
let alice: TestUser
let bob: TestUser
before(async () => {
  root = await makeCa()
  inter = await makeCa('Test S/MIME Intermediate', root)
  alice = await makeUser(inter, 'alice@example.test')
  bob = await makeUser(inter, 'bob@example.test')
})

const content = bytesOf('Content-Type: text/plain\r\n\r\nHello Bob\r\n')
const now = () => new Date()

test('sign then verify: valid through the intermediate the signature carries', async () => {
  const der = await sign(content, { cert: alice.cert, chain: [inter.cert], key: alice.key })
  assert.equal(cmsType(der), 'signed')
  const v = await verify(der, content, { anchors: [root.cert], at: now(), from: ['Alice@Example.test'] })
  assert.equal(v.status, 'valid', v.reason ?? '')
  assert.equal(v.signer?.emails[0], 'alice@example.test')
  assert.equal(v.certificates.length, 2)
  assert.ok(v.signedAt !== null && Math.abs(v.signedAt - Date.now()) < 60_000)
})

test('a changed byte makes the signature invalid', async () => {
  const der = await sign(content, { cert: alice.cert, chain: [inter.cert], key: alice.key })
  const tampered = bytesOf('Content-Type: text/plain\r\n\r\nHello Bab\r\n')
  const v = await verify(der, tampered, { anchors: [root.cert], at: now(), from: ['alice@example.test'] })
  assert.equal(v.status, 'invalid')
  assert.match(v.reason ?? '', /changed/)
})

test('no path to an anchor: untrusted; a directly trusted leaf: valid', async () => {
  const der = await sign(content, { cert: alice.cert, chain: [], key: alice.key })
  const opts = { at: now(), from: ['alice@example.test'] }
  assert.equal((await verify(der, content, { ...opts, anchors: [root.cert] })).status, 'untrusted')
  assert.equal((await verify(der, content, { ...opts, anchors: [alice.cert] })).status, 'valid')
})

test('a pinned certificate: valid for mail from its address only, and never an issuer', async () => {
  const der = await sign(content, { cert: alice.cert, chain: [], key: alice.key })
  const pin = { cert: certificateDer(alice.cert), address: 'alice@example.test' }
  const opts = { anchors: [root.cert], at: now(), from: ['Alice@example.test'] }
  assert.equal((await verify(der, content, { ...opts, pinned: [pin] })).status, 'valid')
  const elsewhere = { ...opts, pinned: [{ ...pin, address: 'bob@example.test' }] }
  assert.equal((await verify(der, content, elsewhere)).status, 'untrusted')
  const mallory = await makeCa('Mallory')
  const ceo = await makeUser(mallory, 'ceo@example.test')
  const forged = await sign(content, { cert: ceo.cert, chain: [mallory.cert], key: ceo.key })
  const pinned = [{ cert: certificateDer(mallory.cert), address: 'ceo@example.test' }]
  assert.equal(
    (await verify(forged, content, { anchors: [], at: now(), from: ['ceo@example.test'], pinned })).status,
    'untrusted',
  )
})

test('expired at delivery time: expired; valid when checked at a time inside its validity', async () => {
  const old = await makeUser(inter, 'old@example.test', {
    notBefore: Date.now() - 400 * DAY,
    notAfter: Date.now() - DAY,
  })
  const der = await sign(content, { cert: old.cert, chain: [inter.cert], key: old.key })
  const opts = { anchors: [root.cert], from: ['old@example.test'] }
  assert.equal((await verify(der, content, { ...opts, at: now() })).status, 'expired')
  assert.equal((await verify(der, content, { ...opts, at: new Date(Date.now() - 10 * DAY) })).status, 'valid')
})

test('the certificate names another address: mismatch', async () => {
  const der = await sign(content, { cert: alice.cert, chain: [inter.cert], key: alice.key })
  const v = await verify(der, content, { anchors: [root.cert], at: now(), from: ['mallory@example.test'] })
  assert.equal(v.status, 'mismatch')
})

test('a signer certificate whose extKeyUsage leaves out emailProtection: untrusted', async () => {
  const tls = await makeUser(inter, 'tls@example.test', { eku: ['1.3.6.1.5.5.7.3.1', '1.3.6.1.5.5.7.3.2'] })
  const der = await sign(content, { cert: tls.cert, chain: [inter.cert], key: tls.key })
  const v = await verify(der, content, { anchors: [root.cert], at: now(), from: ['tls@example.test'] })
  assert.equal(v.status, 'untrusted')
  assert.match(v.reason ?? '', /email/)
  const any = await makeUser(inter, 'any@example.test', { eku: ['2.5.29.37.0'] })
  const anyDer = await sign(content, { cert: any.cert, chain: [inter.cert], key: any.key })
  const anyV = await verify(anyDer, content, { anchors: [root.cert], at: now(), from: ['any@example.test'] })
  assert.equal(anyV.status, 'valid', anyV.reason ?? '')
})

test('ECDSA signer verifies', async () => {
  const ec = await makeUser(inter, 'ec@example.test', { ec: true })
  const der = await sign(content, { cert: ec.cert, chain: [inter.cert], key: ec.key })
  const v = await verify(der, content, { anchors: [root.cert], at: now(), from: ['ec@example.test'] })
  assert.equal(v.status, 'valid', v.reason ?? '')
  assert.equal((await certInfo(ec.cert)).canEncrypt, false)
})

test('garbage is not a signature', async () => {
  const v = await verify(bytesOf('nope'), content, { anchors: [], at: now(), from: [] })
  assert.equal(v.status, 'invalid')
  assert.equal(v.signer, null)
  assert.equal(cmsType(bytesOf('nope')), 'other')
})

test('encrypt to two recipients; each decrypts; a third cannot', async () => {
  const der = await encrypt(content, [alice.cert, bob.cert])
  assert.equal(cmsType(der), 'enveloped')
  assert.deepEqual(await decrypt(der, [{ cert: bob.cert, key: bob.key }]), content)
  assert.deepEqual(await decrypt(der, [{ cert: alice.cert, key: alice.key }]), content)
  const carol = await makeUser(inter, 'carol@example.test')
  await assert.rejects(decrypt(der, [{ cert: carol.cert, key: carol.key }]), /not encrypted to any of your/)
  await assert.rejects(decrypt(bytesOf('x'), []), /cannot be read/)
})

test('a wrong key for the right certificate fails with a decrypt error', async () => {
  const der = await encrypt(content, [bob.cert])
  await assert.rejects(decrypt(der, [{ cert: bob.cert, key: alice.key }]), /cannot be decrypted with your key/)
})

test('RSA PKCS#1 v1.5 round trip; bad padding and out-of-range input are refused', () => {
  const pub = rsaPublicKey(alice.cert)
  const priv = rsaPrivateKey(alice.key.info)
  const msg = bytesOf('session-key-bytes-0123456789abcd')
  assert.deepEqual(rsaDecrypt(priv, rsaEncrypt(pub, msg)), msg)
  assert.throws(() => rsaEncrypt(pub, new Uint8Array(pub.size - 10)), /too long/)
  assert.throws(() => rsaDecrypt(priv, new Uint8Array(pub.size).fill(0xff)), /decryption error/)
  assert.throws(() => rsaDecrypt(priv, new Uint8Array(pub.size)), /decryption error/)
})

test('chain check reports why: unknown issuer', async () => {
  const other = await makeCa('Other Root')
  const r = await verifyChain(alice.cert, [inter.cert], [other.cert], now())
  assert.equal(r.trusted, false)
})

test('certificates read from PEM bundles and DER; info for people', async () => {
  const both = readCertificates(bytesOf(alice.certPem + bob.certPem))
  assert.equal(both.length, 2)
  const one = readCertificates(both[0] as Uint8Array)
  assert.equal(one.length, 1)
  assert.throws(() => readCertificates(bytesOf('hello')), /not a certificate/)
  assert.throws(() => readCertificates(bytesOf('-----BEGIN CERTIFICATE-----\nAAAA')), /not a certificate/)
  const info = await certInfo(alice.cert)
  assert.equal(info.name, 'alice')
  assert.equal(info.issuer, 'Test S/MIME Intermediate')
  assert.equal(info.canSign, true)
  assert.equal(info.canEncrypt, true)
  assert.equal(info.isCa, false)
  assert.match(info.fingerprint, /^[0-9a-f]{64}$/)
  const ca = await certInfo(root.cert)
  assert.equal(ca.isCa, true)
  assert.equal(ca.emails.length, 0)
})

test('keys other than RSA and P-256/384/521 are refused on import', async () => {
  const der = (type: 'ed25519' | 'ec', opts = {}) =>
    new Uint8Array(
      generateKeyPairSync(type as 'ec', opts as { namedCurve: string }).privateKey.export({
        type: 'pkcs8',
        format: 'der',
      }),
    )
  await assert.rejects(importPrivateKey(der('ed25519')), /not supported/)
  await assert.rejects(importPrivateKey(der('ec', { namedCurve: 'secp256k1' })), /not supported/)
})

test('content that does not decrypt under the right key is a decrypt error', async () => {
  const der = await encrypt(content, [bob.cert])
  const env = new pkijs.EnvelopedData({ schema: pkijs.ContentInfo.fromBER(der.slice().buffer).content })
  env.encryptedContentInfo = new pkijs.EncryptedContentInfo({
    contentType: env.encryptedContentInfo.contentType,
    contentEncryptionAlgorithm: env.encryptedContentInfo.contentEncryptionAlgorithm,
    encryptedContent: new asn1js.OctetString({ valueHex: new Uint8Array(17).buffer }),
  })
  const broken = new Uint8Array(
    new pkijs.ContentInfo({ contentType: '1.2.840.113549.1.7.3', content: env.toSchema() }).toSchema().toBER(false),
  )
  await assert.rejects(decrypt(broken, [{ cert: bob.cert, key: bob.key }]), /cannot be decrypted with your key/)
})

test('keys and certificates of different types do not match; RSA operations refuse other keys', async () => {
  const ec = await makeUser(inter, 'ec2@example.test', { ec: true })
  assert.equal(keyMatches(alice.key, ec.cert), false)
  assert.equal(keyMatches(ec.key, alice.cert), false)
  assert.equal(keyMatches(ec.key, ec.cert), true)
  assert.equal(keyMatches(alice.key, bob.cert), false)
  assert.throws(() => rsaPublicKey(ec.cert), /not hold an RSA key/)
  assert.throws(() => rsaPrivateKey(ec.key.info), /not an RSA key/)
})

test('EnvelopedData is not a signature', async () => {
  const v = await verify(await encrypt(content, [bob.cert]), content, { anchors: [], at: now(), from: [] })
  assert.deepEqual([v.status, v.reason], ['invalid', 'The signature cannot be read'])
})
