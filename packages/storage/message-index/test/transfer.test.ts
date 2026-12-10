import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Base64Decoder, IdentityDecoder, QpDecoder, type TransferDecoder, transferDecoder } from '../src/transfer.ts'

const run = (d: TransferDecoder, text: string, step = 1) => {
  const b = Buffer.from(text, 'latin1')
  const out: Uint8Array[] = []
  for (let i = 0; i < b.length; i += step) out.push(d.push(b.subarray(i, i + step)))
  out.push(d.end())
  return Buffer.concat(out).toString('latin1')
}

describe('transfer decoders (RFC 2045 §6)', () => {
  it('decodes base64 across chunk splits, ignoring line breaks', () => {
    for (const step of [1, 3, 100]) {
      const d = new Base64Decoder()
      assert.equal(run(d, 'aGVs\r\nbG8g\r\nd29y bGQ=\r\n', step), 'hello world')
      assert.equal(d.bad, false)
    }
  })

  it('notes invalid base64 and keeps decoding', () => {
    const junk = new Base64Decoder()
    assert.equal(run(junk, 'aGk*'), 'hi')
    assert.equal(junk.bad, true)
    const after = new Base64Decoder()
    assert.equal(run(after, 'aGk=aGk='), 'hihi')
    assert.equal(after.bad, true)
    const partial = new Base64Decoder()
    run(partial, 'aGkx\r\nY')
    assert.equal(partial.bad, true)
  })

  it('decodes quoted-printable with soft breaks across chunk splits', () => {
    for (const step of [1, 2, 100]) {
      const d = new QpDecoder()
      assert.equal(run(d, '=E4=f6 soft= \r\nbreak =3D end=\nx=\r\n', step), '\xe4\xf6 softbreak = endx')
      assert.equal(d.bad, false)
    }
  })

  it('keeps a bad = literally and notes it', () => {
    const d = new QpDecoder()
    assert.equal(run(d, 'a=ZZb', 100), 'a=ZZb')
    assert.equal(d.bad, true)
    const tail = new QpDecoder()
    assert.equal(run(tail, 'x=4', 100), 'x=4')
    assert.equal(tail.bad, true)
    const soft = new QpDecoder()
    assert.equal(run(soft, 'x= \r', 100), 'x')
    assert.equal(soft.bad, false)
  })

  it('passes identity encodings through', () => {
    assert.ok(transferDecoder('7bit') instanceof IdentityDecoder)
    assert.ok(transferDecoder('base64') instanceof Base64Decoder)
    assert.ok(transferDecoder('quoted-printable') instanceof QpDecoder)
    const d = transferDecoder('binary')
    assert.equal(run(d, '=E4', 2), '=E4')
    assert.equal(d.bad, false)
  })
})
