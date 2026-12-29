import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'node:test'
import { dkimKey, memoryKeyStore, signAuthored, signedDomains, parseHeaderBlock } from '#outbound'

const A = 'xn--bcher-kva.example'
const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const store = memoryKeyStore([dkimKey(A, 'sel', pem)])
const message = (from: string) => Buffer.from(`From: ${from}\r\nSubject: s\r\n\r\nbody\r\n`)

describe('signing a message authored with an IDN From domain (RFC 8616 §5: d= is an A-label)', () => {
  for (const from of [
    `x@${A}`,
    `X@${A.toUpperCase()}`,
    'x@bücher.example',
    'Jörg <jörg@BÜCHER.example>',
    'x@bu\u0308cher.example',
    '<x@bücher.example> (comment)',
    `x@${A}.`,
  ]) {
    it(`signs for the A-label of ${JSON.stringify(from)}`, async () => {
      const r = await signAuthored(message(from), store)
      assert.equal(r.domain, A)
      assert.equal(r.signed, true)
      const signature = Buffer.from(r.message).toString('utf8').split('\r\n')[0]
      assert.match(signature as string, new RegExp(`^DKIM-Signature: .*\\bd=${A};`))
      assert.match(signature as string, /^\p{ASCII}*$/u)
    })
  }

  it('leaves a message without a valid From domain unsigned', async () => {
    const r = await signAuthored(message('x@a·b.example'), store)
    assert.equal(r.signed, false)
  })

  it('does not sign twice for a domain whose signature has a U-label d=', async () => {
    const once = (await signAuthored(message('x@bücher.example'), store)).message
    const withU = Buffer.from(Buffer.from(once).toString('utf8').replace(`d=${A};`, 'd=bücher.example;'))
    assert.deepEqual([...signedDomains(parseHeaderBlock(withU).fields)], [A])
    assert.equal((await signAuthored(withU, store)).signed, false)
  })
})
