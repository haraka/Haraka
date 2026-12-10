import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { SENDER_AUTH_NOTE, type SenderAuth } from '@haraka/queue'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from './support/harness.ts'

const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))
const zone = {
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
  'src.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
}

const note = (verified: boolean, spf: string | null = 'softfail'): Record<string, SenderAuth> => ({
  [SENDER_AUTH_NOTE]: { verified, by: verified ? 'spf' : null, spf },
})

describe('DSNs to unverified senders (backscatter)', () => {
  async function run(mail: Parameters<typeof enqueue>[1], settings: Parameters<typeof harness>[0]['settings'] = {}) {
    const s = await startSink({
      dsn: false,
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const h = harness({ zone, ports: { '*': s.port }, settings })
    await enqueue(h.store, mail)
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'queue empty')
    await h.close()
    const lines = h.kit.lines.map((l) => JSON.parse(l) as { msg: string; queue_id?: string })
    return { dsns: s.messages.filter((m) => m.from === ''), lines }
  }

  it('a failure DSN to an unverified sender is logged against the queue item, not sent', async () => {
    const { dsns, lines } = await run({ to: ['bad@example.test'], notes: note(false), remoteIp: '192.0.2.1' })
    assert.equal(dsns.length, 0)
    const line = lines.find((l) => /not sent/.test(l.msg))
    assert.match(line?.msg ?? '', /^failed DSN for bad@example\.test to <a@src\.test> not sent: sender not verified/)
    assert.ok(line?.queue_id)
  })

  it('mail received without a verdict counts as unverified', async () => {
    const { dsns } = await run({ to: ['bad@example.test'], remoteIp: '192.0.2.1' })
    assert.equal(dsns.length, 0)
  })

  it('a verified sender gets the failure DSN with RET=FULL', async () => {
    const { dsns } = await run({
      to: ['bad@example.test'],
      notes: note(true),
      remoteIp: '192.0.2.1',
      dsn: { ret: 'FULL' },
    })
    assert.equal(dsns.length, 1)
    assert.match(dsns[0]?.body.toString() ?? '', /Content-Type: message\/rfc822/)
  })

  it('a DSN returning 8-bit content goes BODY=8BITMIME; a 7-bit one without BODY', async () => {
    const mail = { to: ['bad@example.test'], notes: note(true), remoteIp: '192.0.2.1', dsn: { ret: 'FULL' as const } }
    const eightBit = await run({ ...mail, mailParams: { BODY: '8BITMIME' }, body: 'Subject: x\r\n\r\nGrüße\r\n' })
    assert.equal(eightBit.dsns[0]?.mailParams.BODY, '8BITMIME')
    assert.equal((await run(mail)).dsns[0]?.mailParams.BODY, undefined)
  })

  it('unverified = send sends failure DSNs, headers only even for RET=FULL', async () => {
    const { dsns } = await run(
      { to: ['bad@example.test'], notes: note(false), remoteIp: '192.0.2.1', dsn: { ret: 'FULL' } },
      { dsnUnverified: 'send' },
    )
    assert.equal(dsns.length, 1)
    const body = dsns[0]?.body.toString() ?? ''
    assert.match(body, /Content-Type: text\/rfc822-headers/)
    assert.doesNotMatch(body, /body line/)
  })

  it('NOTIFY=SUCCESS from an unverified sender is never honoured, even with unverified = send', async () => {
    const mail = {
      to: ['ok@example.test'],
      notes: note(false),
      remoteIp: '192.0.2.1',
      rcptParams: { NOTIFY: 'SUCCESS' },
    }
    assert.equal((await run(mail, { dsnUnverified: 'send' })).dsns.length, 0)
    assert.equal((await run({ ...mail, notes: note(true) })).dsns.length, 1)
  })
})
