import assert from 'node:assert/strict'
import { createCipheriv, createECDH, createHmac } from 'node:crypto'
import { describe, it } from 'node:test'

import { fromBase64url as b64, toBase64url } from '../../../src/jmap/push/base64url.ts'
import { encryptAes128gcm, encryptWebPush } from '../../../src/jmap/push/ece.ts'
import { decryptAes128gcm, decryptWebPush, parseContentHeader } from './receiver.ts'

const strip = (s: string) => s.replace(/\s+/g, '')
const text = (b: Uint8Array) => new TextDecoder().decode(b)

// RFC 8291 §5 and Appendix A.
const rfc8291 = {
  plaintext: b64('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'),
  asPublic: b64(strip('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8')),
  asPrivate: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  uaPublic: b64(strip('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4')),
  uaPrivate: b64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
  salt: b64('DGv6ra1nlYgDCS1FRnbzlw'),
  auth: b64('BTBZMqHH6r4Tts7J_aSIgg'),
  body: b64(
    strip(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
      pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
  ),
}
const receiver = { privateKey: rfc8291.uaPrivate, publicKey: rfc8291.uaPublic, auth: rfc8291.auth }

/** Seals raw (already padded) records straight from the RFC 8188 §2.2/§2.3 derivation, to build bodies the encoder refuses to. */
function seal(ikm: Uint8Array, salt: Uint8Array, rs: number, records: Uint8Array[]): Uint8Array {
  const hmac = (key: Uint8Array, data: string | Uint8Array) => createHmac('sha256', key).update(data).digest()
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16)
  const nonce = hmac(prk, 'Content-Encoding: nonce\0\x01').subarray(0, 12)
  const header = Buffer.alloc(21)
  header.set(salt)
  header.writeUInt32BE(rs, 16)
  const out: Uint8Array[] = [header]
  records.forEach((record, seq) => {
    const n = Buffer.from(nonce)
    n[11] = (n[11] as number) ^ seq
    const c = createCipheriv('aes-128-gcm', cek, n)
    out.push(c.update(record), c.final(), c.getAuthTag())
  })
  return new Uint8Array(Buffer.concat(out))
}

function newReceiver() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    privateKey: new Uint8Array(ecdh.getPrivateKey()),
    publicKey: new Uint8Array(ecdh.getPublicKey()),
    auth: new Uint8Array(16).fill(7),
  }
}

describe('RFC 8188 aes128gcm', () => {
  it('decrypts the §3.1 single-record example', () => {
    const body = b64('I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg')
    assert.equal(text(decryptAes128gcm(body, b64('yqdlZ-tYemfogSmv7Ws5PQ'))), 'I am the walrus')
  })

  it('reproduces the §3.1 example body from its salt', () => {
    const body = b64('I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg')
    const out = encryptAes128gcm(new TextEncoder().encode('I am the walrus'), b64('yqdlZ-tYemfogSmv7Ws5PQ'), {
      salt: body.subarray(0, 16),
    })
    assert.deepEqual(out, body)
  })

  it('decrypts the §3.2 multi-record example with keyid "a1"', () => {
    const body = b64(
      'uNCkWiNYzKTnBN9ji3-qWAAAABkCYTHOG8chz_gnvgOqdGYovxyjuqRyJFjEDyoF1Fvkj6hQPdPHI51OEUKEpgz3SsLWIqS_uA',
    )
    const header = parseContentHeader(body)
    assert.equal(header.recordSize, 25)
    assert.equal(text(header.keyid), 'a1')
    assert.equal(text(decryptAes128gcm(body, b64('BO3ZVPxUlnLORbVGMpbT1Q'))), 'I am the walrus')
  })

  it('detects a multi-record body truncated at a record boundary', () => {
    const body = b64(
      'uNCkWiNYzKTnBN9ji3-qWAAAABkCYTHOG8chz_gnvgOqdGYovxyjuqRyJFjEDyoF1Fvkj6hQPdPHI51OEUKEpgz3SsLWIqS_uA',
    )
    const firstRecordOnly = body.subarray(0, 21 + 2 + 25)
    assert.throws(() => decryptAes128gcm(firstRecordOnly, b64('BO3ZVPxUlnLORbVGMpbT1Q')), /wrong padding delimiter/)
  })

  it('rejects records without a delimiter or with the wrong one (§2)', () => {
    const ikm = new Uint8Array(16).fill(3)
    const salt = new Uint8Array(16).fill(9)
    const ok = seal(ikm, salt, 40, [Uint8Array.of(104, 105, 2, 0, 0)])
    assert.equal(text(decryptAes128gcm(ok, ikm)), 'hi')
    assert.throws(() => decryptAes128gcm(seal(ikm, salt, 40, [new Uint8Array(4)]), ikm), /no padding delimiter/)
    assert.throws(() => decryptAes128gcm(seal(ikm, salt, 40, [Uint8Array.of(1)]), ikm), /wrong padding delimiter/)
    const nonFinalTwo = seal(ikm, salt, 19, [Uint8Array.of(65, 66, 2), Uint8Array.of(2)])
    assert.throws(() => decryptAes128gcm(nonFinalTwo, ikm), /wrong padding delimiter/)
    assert.equal(
      text(decryptAes128gcm(seal(ikm, salt, 19, [Uint8Array.of(65, 66, 1), Uint8Array.of(67, 2)]), ikm)),
      'ABC',
    )
  })

  it('validates header and options', () => {
    const ikm = new Uint8Array(16)
    assert.throws(() => parseContentHeader(new Uint8Array(20)), /truncated header/)
    const shortId = new Uint8Array(21)
    shortId[20] = 5
    assert.throws(() => parseContentHeader(shortId), /truncated header/)
    assert.throws(() => parseContentHeader(new Uint8Array(21)), /record size too small/)
    assert.throws(
      () => decryptAes128gcm(encryptAes128gcm(new Uint8Array(1), ikm).subarray(0, 30), ikm),
      /truncated record/,
    )
    assert.throws(() => encryptAes128gcm(new Uint8Array(1), ikm, { salt: new Uint8Array(15) }), /salt/)
    assert.throws(() => encryptAes128gcm(new Uint8Array(1), ikm, { keyid: new Uint8Array(256) }), /keyid/)
    assert.throws(() => encryptAes128gcm(new Uint8Array(1), ikm, { recordSize: 2 ** 32 }), /record size/)
    assert.throws(() => encryptAes128gcm(new Uint8Array(1), ikm, { recordSize: 1.5 }), /record size/)
    assert.throws(() => encryptAes128gcm(new Uint8Array(10), ikm, { recordSize: 27 }), /one record/)
    assert.equal(encryptAes128gcm(new Uint8Array(10), ikm, { recordSize: 28 }).length, 21 + 27)
  })
})

describe('RFC 8291 Web Push encryption', () => {
  it('reproduces the Appendix A body exactly', () => {
    const body = encryptWebPush(
      rfc8291.plaintext,
      { p256dh: rfc8291.uaPublic, auth: rfc8291.auth },
      { salt: rfc8291.salt, senderPrivateKey: rfc8291.asPrivate },
    )
    assert.equal(toBase64url(body), toBase64url(rfc8291.body))
    assert.deepEqual(parseContentHeader(body).keyid, rfc8291.asPublic)
  })

  it('decrypts the §5 example body', () => {
    assert.equal(text(decryptWebPush(rfc8291.body, receiver)), 'When I grow up, I want to be a watermelon')
  })

  it('round-trips with a random sender key and salt', () => {
    const ua = newReceiver()
    const payload = new TextEncoder().encode(JSON.stringify({ '@type': 'StateChange', changed: {} }))
    const a = encryptWebPush(payload, { p256dh: ua.publicKey, auth: ua.auth })
    const b = encryptWebPush(payload, { p256dh: ua.publicKey, auth: ua.auth })
    assert.notDeepEqual(a.subarray(0, 16), b.subarray(0, 16))
    assert.deepEqual(decryptWebPush(a, ua), payload)
    assert.deepEqual(decryptWebPush(b, ua), payload)
  })

  it('fits the RFC 8291 §4 maximum of 3993 plaintext octets in 4096', () => {
    const ua = newReceiver()
    const body = encryptWebPush(new Uint8Array(3993).fill(65), { p256dh: ua.publicKey, auth: ua.auth })
    assert.equal(body.length, 4096)
    assert.equal(decryptWebPush(body, ua).length, 3993)
    assert.throws(() => encryptWebPush(new Uint8Array(4080), { p256dh: ua.publicKey, auth: ua.auth }), /one record/)
    const big = encryptWebPush(new Uint8Array(5000), { p256dh: ua.publicKey, auth: ua.auth }, { recordSize: 8192 })
    assert.equal(decryptWebPush(big, ua).length, 5000)
  })

  it('fails with the wrong auth secret or receiver key', () => {
    assert.throws(() => decryptWebPush(rfc8291.body, { ...receiver, auth: new Uint8Array(16) }), /decryption failed/)
    const other = newReceiver()
    assert.throws(() => decryptWebPush(rfc8291.body, { ...other, auth: rfc8291.auth }), /decryption failed/)
  })

  it('fails on a truncated or tampered body', () => {
    assert.throws(() => decryptWebPush(rfc8291.body.subarray(0, 140), receiver), /decryption failed/)
    assert.throws(() => decryptWebPush(rfc8291.body.subarray(0, 100), receiver), /truncated record/)
    assert.throws(() => decryptWebPush(rfc8291.body.subarray(0, 60), receiver), /truncated header/)
    const tampered = new Uint8Array(rfc8291.body)
    tampered[100] = (tampered[100] as number) ^ 1
    assert.throws(() => decryptWebPush(tampered, receiver), /decryption failed/)
  })

  it('rejects malformed keys', () => {
    const sub = { p256dh: rfc8291.uaPublic, auth: rfc8291.auth }
    assert.throws(() => encryptWebPush(new Uint8Array(1), { ...sub, p256dh: rfc8291.uaPublic.subarray(1) }), /p256dh/)
    assert.throws(() => encryptWebPush(new Uint8Array(1), { ...sub, auth: new Uint8Array(15) }), /auth/)
    const offCurve = new Uint8Array(rfc8291.uaPublic)
    offCurve[64] = (offCurve[64] as number) ^ 1
    assert.throws(() => encryptWebPush(new Uint8Array(1), { ...sub, p256dh: offCurve }))
    const noKeyid = encryptAes128gcm(new Uint8Array(1), new Uint8Array(16))
    assert.throws(() => decryptWebPush(noKeyid, receiver), /keyid/)
  })
})

describe('base64url', () => {
  it('rejects characters outside the alphabet and impossible lengths', () => {
    assert.throws(() => b64('ab+c'), TypeError)
    assert.throws(() => b64('abcde'), TypeError)
    assert.deepEqual(b64(''), new Uint8Array(0))
  })
})
