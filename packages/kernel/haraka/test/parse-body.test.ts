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
    assert.equal(txn.legacy.body.bodytext, 'abc\ndefg\nend')
  })

  it('takes linear time on a body without line ends (BDAT carries any)', async () => {
    const txn = transaction()
    const body = txn.startBody()
    body.push(Buffer.from('Subject: x\r\n\r\n'))
    const chunk = Buffer.alloc(1 << 16, 0x61)
    for (let i = 0; i < 512; i++) body.push(chunk)
    txn.legacy.parse_body = true
    const started = performance.now()
    await txn.finishBody()
    const ms = performance.now() - started
    assert.equal(txn.legacy.body.bodytext.length, 512 << 16)
    assert.ok(ms < 6000, `${Math.round(ms)} ms for 32 MiB`)
  })
})
