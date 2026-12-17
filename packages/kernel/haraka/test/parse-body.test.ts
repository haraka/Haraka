import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SmtpSession } from '../src/smtp/state.ts'

const transaction = () =>
  new SmtpSession('S' as never, {
    protocol: 'smtp',
    listener: { name: 'mx' } as never,
    remote: { ip: '192.0.2.1', port: 1 },
    local: { ip: '127.0.0.1', port: 25, host: 'mx.test' },
    proxy: null,
    tls: null,
    scope: {} as never,
    host: {} as never,
    server: {},
  }).begin()

describe('parse_body: the v3 MIME body from the received message', () => {
  it('hands the body parser whole lines, also across chunks', async () => {
    const txn = transaction()
    const body = txn.startBody()
    for (const part of ['Subject: x\r\n\r\nab', 'c\r\nde', 'f', 'g\r\nend']) body.push(Buffer.from(part))
    txn.legacy.parse_body = true
    await txn.finishBody()
    await txn.parseLegacyBody()
    assert.equal(txn.legacy.body.bodytext, 'abc\ndefg\nend')
  })

  // quadratic before: each chunk re-joined the unfinished line, about 130 GB of copying here (past the test timeout)
  it('joins an unfinished line once, however many chunks it spans (BDAT carries any)', async () => {
    const txn = transaction()
    const body = txn.startBody()
    body.push(Buffer.from('Subject: x\r\n\r\n'))
    const chunk = Buffer.alloc(64, 0x61)
    for (let i = 0; i < 1 << 16; i++) body.push(chunk)
    txn.legacy.parse_body = true
    await txn.finishBody()
    await txn.parseLegacyBody()
    assert.equal(txn.legacy.body.bodytext.length, 64 << 16)
  })
})
