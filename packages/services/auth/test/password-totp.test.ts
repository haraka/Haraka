import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  base32Decode,
  base32Encode,
  hashPassword,
  hotp,
  needsRehash,
  newTotpSecret,
  parsePasswordHash,
  preparePassword,
  totpStep,
  totpUri,
  verifyPassword,
  verifyTotp,
} from '@haraka/auth'

const fast = { ln: 4, r: 8, p: 1 }

test('scrypt: PHC format, verify, wrong password, rehash detection', async () => {
  const hash = await hashPassword('pencil', fast)
  assert.match(hash, /^\$scrypt\$ln=4,r=8,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/)
  assert.equal(await verifyPassword('pencil', hash), true)
  assert.equal(await verifyPassword('pencil ', hash), false)
  assert.notEqual(await hashPassword('pencil', fast), hash)
  assert.equal(needsRehash(hash, fast), false)
  assert.equal(needsRehash(hash), true)
  assert.equal(needsRehash('garbage'), true)
  assert.equal(await verifyPassword('pencil', 'garbage'), false)
  assert.equal(parsePasswordHash('$scrypt$ln=0,r=8,p=1$AAAA$AAAA'), null)
  assert.equal(parsePasswordHash('$scrypt$ln=30,r=8,p=1$AAAA$AAAA'), null)
  assert.equal(parsePasswordHash('$scrypt$ln=4,r=0,p=1$AAAA$AAAA'), null)
  assert.equal(parsePasswordHash('$scrypt$ln=4,r=8,p=0$AAAA$AAAA'), null)
  assert.equal(await verifyPassword('pencil', '$scrypt$ln=4,r=8,p=1$AAAA$AAAA'), false)
  assert.ok((await hashPassword('x')).startsWith('$scrypt$ln=15,r=8,p=1$'))
})

test('passwords are prepared as RFC 8265 OpaqueString: NFC and non-ASCII spaces', async () => {
  assert.equal(preparePassword('a\u00A0b\u3000c'), 'a b c')
  assert.equal(preparePassword('e\u0301'), '\u00E9')
  const hash = await hashPassword('caf\u00E9 bar', fast)
  assert.equal(await verifyPassword('cafe\u0301\u2002bar', hash), true)
})

test('base32 round trip and rejects', () => {
  for (const len of [0, 1, 5, 10, 20, 33]) {
    const bytes = Buffer.from(Array.from({ length: len }, (_, i) => (i * 37) & 0xff))
    assert.deepEqual(base32Decode(base32Encode(bytes)), bytes)
  }
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI')
  assert.deepEqual(base32Decode('mzxw 6ytb-oi=='), Buffer.from('foobar'))
  assert.equal(base32Decode('MZ1'), null)
  assert.equal(newTotpSecret().length, 32)
})

test('RFC 4226 Appendix D and RFC 6238 Appendix B (SHA-1) vectors', () => {
  const key = Buffer.from('12345678901234567890')
  assert.deepEqual(
    Array.from({ length: 10 }, (_, i) => hotp(key, i)),
    ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'],
  )
  assert.equal(hotp(key, totpStep(59_000), 8), '94287082')
  assert.equal(hotp(key, totpStep(1_111_111_109_000), 8), '07081804')
  assert.equal(hotp(key, totpStep(20_000_000_000_000), 8), '65353130')
})

test('verifyTotp: window, malformed codes, digits', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'))
  const now = 1_111_111_109_000
  const step = totpStep(now)
  const key = Buffer.from('12345678901234567890')
  assert.equal(verifyTotp(secret, hotp(key, step), now), step)
  assert.equal(verifyTotp(secret, hotp(key, step - 1), now), step - 1)
  assert.equal(verifyTotp(secret, hotp(key, step + 1), now), step + 1)
  assert.equal(verifyTotp(secret, hotp(key, step + 2), now), null)
  assert.equal(verifyTotp(secret, hotp(key, step + 2), now, { window: 2 }), step + 2)
  assert.equal(verifyTotp(secret, '12345', now), null)
  assert.equal(verifyTotp(secret, 'abcdef', now), null)
  assert.equal(verifyTotp('not base32!', '123456', now), null)
  assert.equal(verifyTotp(secret, hotp(key, step, 8), now, { digits: 8 }), step)
})

test('otpauth URI', () => {
  assert.equal(
    totpUri('JBSWY3DPEHPK3PXP', 'alice@example.com', 'Example Mail'),
    'otpauth://totp/Example%20Mail:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Example%20Mail&algorithm=SHA1&digits=6&period=30',
  )
})
