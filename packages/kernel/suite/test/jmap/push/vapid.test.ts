import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { webcrypto } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { fromBase64url, toBase64url } from '../../../src/jmap/push/base64url.ts'
import { audienceOf, generateVapidKeys, persistentVapidKeys, vapidHeader } from '../../../src/jmap/push/vapid.ts'
import { verifyVapidHeader } from './receiver.ts'

const endpoint = 'https://push.example.net:8443/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV?x=1'
const subject = 'mailto:postmaster@example.com'
const NOW = 1_700_000_000_000
const now = () => NOW
const keys = generateVapidKeys()
const enc = (o: unknown) => toBase64url(new TextEncoder().encode(JSON.stringify(o)))

function parts(header: string) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header)
  assert.ok(m, header)
  const [head, body, sig] = (m[1] as string).split('.') as [string, string, string]
  return { head, body, sig, k: m[2] as string }
}

/** Re-signs arbitrary claims with the test key so claim checks can be exercised past the signature check. */
async function signed(claims: unknown, jwtHeader: unknown = { typ: 'JWT', alg: 'ES256' }): Promise<string> {
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: toBase64url(keys.publicKey.subarray(1, 33)),
    y: toBase64url(keys.publicKey.subarray(33)),
    d: toBase64url(keys.privateKey),
  }
  const key = await webcrypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const input = `${enc(jwtHeader)}.${enc(claims)}`
  const sig = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(input))
  return `vapid t=${input}.${toBase64url(new Uint8Array(sig))}, k=${toBase64url(keys.publicKey)}`
}

describe('RFC 8292 VAPID', () => {
  it('generates raw P-256 keys', () => {
    assert.equal(keys.publicKey.length, 65)
    assert.equal(keys.publicKey[0], 4)
    assert.equal(keys.privateKey.length, 32)
  })

  it('builds a header whose JWT has the §2 claims and a raw r||s signature', async () => {
    const header = vapidHeader(endpoint, keys, { subject, now })
    const { head, body, sig, k } = parts(header)
    assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' })
    assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url').toString()), {
      aud: 'https://push.example.net:8443',
      exp: NOW / 1000 + 12 * 3600,
      sub: subject,
    })
    assert.equal(fromBase64url(sig).length, 64)
    assert.deepEqual(fromBase64url(k), keys.publicKey)
    // WebCrypto ECDSA takes the JOSE (IEEE P1363) form, so it is an independent check of the encoding.
    const pub = await webcrypto.subtle.importKey('raw', keys.publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'verify',
    ])
    const ok = await webcrypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pub,
      fromBase64url(sig),
      new TextEncoder().encode(`${head}.${body}`),
    )
    assert.equal(ok, true)
  })

  it('round-trips through verifyVapidHeader', () => {
    const header = vapidHeader(endpoint, keys, { subject, now, expiresInSeconds: 60 })
    const v = verifyVapidHeader(header, 'https://push.example.net:8443/other', now)
    assert.equal(v.aud, audienceOf(endpoint))
    assert.equal(v.exp, NOW / 1000 + 60)
    assert.equal(v.sub, subject)
    assert.deepEqual(v.publicKey, keys.publicKey)
    assert.ok(verifyVapidHeader(vapidHeader(endpoint, keys, { subject }), endpoint))
  })

  it('accepts quoted parameters, any scheme case and a JWT without sub', async () => {
    const { head, body, sig, k } = parts(vapidHeader(endpoint, keys, { subject, now }))
    assert.equal(verifyVapidHeader(`VAPID  k="${k}",t="${head}.${body}.${sig}"`, endpoint, now).sub, subject)
    const noSub = verifyVapidHeader(await signed({ aud: audienceOf(endpoint), exp: NOW / 1000 + 10 }), endpoint, now)
    assert.equal('sub' in noSub, false)
  })

  it('limits the expiry to 24 hours', () => {
    assert.throws(() => vapidHeader(endpoint, keys, { subject, expiresInSeconds: 86401 }), /24 hours/)
    assert.throws(() => vapidHeader(endpoint, keys, { subject, expiresInSeconds: 0 }), /24 hours/)
    assert.ok(vapidHeader(endpoint, keys, { subject, expiresInSeconds: 86400 }))
  })

  it('rejects malformed keys', () => {
    assert.throws(
      () => vapidHeader(endpoint, { ...keys, privateKey: keys.privateKey.subarray(1) }, { subject }),
      /32 octets/,
    )
    assert.throws(
      () => vapidHeader(endpoint, { ...keys, publicKey: keys.publicKey.subarray(1) }, { subject }),
      /65-octet/,
    )
    const other = generateVapidKeys()
    assert.throws(() => vapidHeader(endpoint, { ...keys, publicKey: other.publicKey }, { subject }))
  })

  it('rejects headers a push service must refuse', async () => {
    const good = vapidHeader(endpoint, keys, { subject, now })
    const { head, body, sig, k } = parts(good)
    const other = toBase64url(generateVapidKeys().publicKey)
    const aud = audienceOf(endpoint)
    const cases: [string, RegExp][] = [
      [`Bearer ${head}.${body}.${sig}`, /not a vapid/],
      ['vapid t', /malformed parameter/],
      [`vapid k=${k}`, /missing t or k/],
      [`vapid t=${head}.${body}.${sig}`, /missing t or k/],
      [`vapid t=${head}.${body}, k=${k}`, /malformed JWT/],
      [`vapid t=${head}.!!.${sig}, k=${k}`, /malformed JWT/],
      [`vapid t=${head}.${body}.${sig}, k=${k}!`, /base64url/],
      [`vapid t=${head}.${toBase64url(new TextEncoder().encode('{'))}.${sig}, k=${k}`, /malformed JWT/],
      [`vapid t=${head}.${body}.${sig}, k=${other}`, /bad signature/],
      [`vapid t=${head}.${enc({ aud, exp: NOW / 1000 + 99, sub: subject })}.${sig}, k=${k}`, /bad signature/],
      [await signed({ aud, exp: NOW / 1000 }, { alg: 'HS256' }), /ES256/],
      [await signed({ aud, exp: NOW / 1000 }, null), /ES256/],
      [await signed({ aud: 'https://evil.example', exp: NOW / 1000 + 10 }), /aud/],
      [await signed(null), /aud/],
      [await signed({ aud, exp: NOW / 1000 }), /expired/],
      [await signed({ aud, exp: String(NOW / 1000 + 10) }), /expired/],
      [await signed({ aud, exp: NOW / 1000 + 86401 }), /24 hours/],
      [await signed({ aud, exp: NOW / 1000 + 10, sub: 5 }), /sub/],
    ]
    for (const [header, err] of cases) assert.throws(() => verifyVapidHeader(header, endpoint, now), err, header)
    assert.throws(() => verifyVapidHeader(good, endpoint, () => NOW + 13 * 3600_000), /expired/)
  })
})

describe('persistentVapidKeys', () => {
  it('workers starting together agree on one pair, and leave no temporary file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-vapid-'))
    const file = path.join(dir, 'data', 'vapid.json')
    const module = path.join(import.meta.dirname, '..', '..', '..', 'src', 'jmap', 'push', 'vapid.ts')
    const script = `import { persistentVapidKeys } from ${JSON.stringify(module)}; process.stdout.write(Buffer.from(persistentVapidKeys(${JSON.stringify(file)}).publicKey).toString('hex'))`
    const run = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          env: { ...process.env, NODE_V8_COVERAGE: '' },
        })
        let out = ''
        child.stdout.on('data', (d) => (out += d))
        child.on('error', reject)
        child.on('close', () => resolve(out))
      })
    try {
      const keys = await Promise.all([run(), run(), run(), run()])
      assert.equal(new Set(keys).size, 1, keys.join(' '))
      assert.equal(Buffer.from(persistentVapidKeys(file).publicKey).toString('hex'), keys[0])
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['vapid.json'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an unreadable file is an error, not a reason for a new pair', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-vapid-'))
    try {
      fs.mkdirSync(path.join(dir, 'vapid.json'))
      assert.throws(() => persistentVapidKeys(path.join(dir, 'vapid.json')), { code: 'EISDIR' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
