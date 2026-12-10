import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { test } from 'node:test'
import { cramMd5Contexts, cramMd5Digest, MD5_INIT, md5Finish } from '@haraka/sasl'

test('MD5 matches node:crypto for lengths around the block boundaries (RFC 1321 A.5 included)', () => {
  assert.equal(md5Finish(MD5_INIT, Buffer.from('abc'), 0).toString('hex'), '900150983cd24fb0d6963f7d28e17f72')
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const data = Buffer.alloc(n, n & 0xff)
    assert.equal(md5Finish(MD5_INIT, data, 0).toString('hex'), createHash('md5').update(data).digest('hex'))
  }
})

test('HMAC-MD5 from stored contexts equals HMAC-MD5 from the secret (RFC 2104, RFC 2195 example)', () => {
  const ctx = cramMd5Contexts(Buffer.from('tanstaaftanstaaf'))
  assert.match(ctx, /^[0-9a-f]{64}$/)
  const challenge = Buffer.from('<1896.697170952@postoffice.reston.mci.net>')
  assert.equal(cramMd5Digest(ctx, challenge).toString('hex'), 'b913a602c7eda7a495b4e6e7334d3890')
  for (const secret of ['', 'x', 'a'.repeat(64), 'b'.repeat(65), 'caf\u00e9']) {
    const s = Buffer.from(secret)
    assert.deepEqual(cramMd5Digest(cramMd5Contexts(s), challenge), createHmac('md5', s).update(challenge).digest())
  }
})
