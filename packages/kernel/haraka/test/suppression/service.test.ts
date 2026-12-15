import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import type { BounceCategory, TenantId } from '#core'
import { waitFor } from '@haraka/testing'
import type { FblChannels } from '../../src/suppression/fbl.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'
import { bounceCategories, hardBounce, suppressionSchema } from '../../src/suppression/service.ts'
import { type Booted, boot, fixture } from './support.ts'

const DAY = 86_400_000
const pgServer = lazyPostgres()
after(() => pgServer.stop())
const A = 'tenant-a' as TenantId

const bounce = (tenant: TenantId | null, address: string, code: number, enhanced?: string, category?: BounceCategory) =>
  diagnostics_channel.channel('haraka:delivery:bounced').publish({
    item: { id: 'Q1', tenant, traceId: 't1' },
    attempt: 1,
    messageId: null,
    recipients: [
      {
        address,
        reply: { code, ...(enhanced && { enhanced }), lines: ['no such user'] },
        host: 'mx',
        ...(category && { category }),
      },
    ],
    ip: null,
    site: null,
    source: null,
  })

/** One SMTP transaction that sends `message` to the FBL address; the replies. */
async function deliver(b: Booted, message: string, rcpt = 'fbl@sender.example'): Promise<string[]> {
  const c = b.server.inject('mx', { ip: '198.51.100.7', port: 1 })
  const out = [(await c.read()).toString()]
  for (const l of ['EHLO isp.example', 'MAIL FROM:<>', `RCPT TO:<${rcpt}>`, 'DATA']) {
    c.write(`${l}\r\n`)
    out.push((await c.read()).toString())
  }
  c.write(`${message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')}\r\n.\r\n`)
  out.push((await c.read()).toString())
  await c.end()
  return out
}

describe('suppression service', () => {
  let dir: string
  before(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppression-svc-'))
  })
  after(() => fsp.rm(dir, { recursive: true, force: true }))

  it('counts hard bounces per tenant and suppresses at the threshold, for `expire`', async () => {
    const b = await boot(dir, { bounce: { threshold: 2, expire: '7d' } })
    try {
      bounce(A, 'Bob@x.example', 550, '5.1.1', 'invalid_recipient')
      bounce(A, 'bob@x.example', 550, '5.7.1', 'policy') // a policy refusal is not about the address
      bounce(A, 'bob@x.example', 550, '5.1.1', 'reputation') // the category decides, not the code
      bounce(A, 'bob@x.example', 550, '5.1.1') // nor is a recipient without a category
      bounce(A, 'bob@x.example', 452, '4.2.2', 'invalid_recipient')
      bounce(null, 'bob@x.example', 550, '5.1.1', 'invalid_recipient')
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(await b.list.check(A, ['bob@x.example'], undefined), [null])
      bounce(A, 'bob@x.example', 550, '5.2.1', 'invalid_recipient')
      const [entry] = await waitFor(async () => {
        const got = await b.list.check(A, ['bob@x.example'])
        return got[0] ? got : null
      }, 'the bounce entry')
      assert.deepEqual(entry, {
        tenant: A,
        target: 'bob@x.example',
        reason: 'bounce',
        source: 'bounce',
        created: b.clock.t,
        expires: b.clock.t + 7 * DAY,
      })
      // tenant isolation: one bounce on the install's own list is under the threshold
      assert.deepEqual(await b.list.check(null, ['bob@x.example']), [null])
      assert.ok(b.records.some((r) => /suppressed bob@x\.example: 2 hard bounce/.test(r.msg) && r.queue_id === 'Q1'))
      // expiry: a week on, mail goes to it again
      b.clock.t += 7 * DAY
      assert.deepEqual(await b.list.check(A, ['bob@x.example']), [null])
      const metrics = await (await fetch(`${b.http}/api/v1/metrics`)).text()
      assert.match(metrics, /haraka_suppression_added_total\{reason="bounce"\} 1/)
    } finally {
      await b.server.close()
    }
  })

  it('with threshold = 0 ignores bounces; it refuses a bad target', async () => {
    const b = await boot(dir, { bounce: { threshold: 0 } })
    try {
      bounce(null, 'c@x.example', 550, '5.1.1', 'invalid_recipient')
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(await b.list.check(null, ['c@x.example']), [null])
      await assert.rejects(b.list.add({ tenant: null, target: 'nonsense', reason: 'manual', source: 'x' }), {
        code: 'SUPPRESSION_INVALID',
      })
      const aborted = AbortSignal.abort()
      await assert.rejects(b.list.check(null, ['a@b.c'], aborted))
      await assert.rejects(b.list.add({ tenant: null, target: 'a@b.c', reason: 'manual', source: 'x' }, aborted))
      await assert.rejects(b.list.remove(null, 'a@b.c', aborted))
      await assert.rejects(b.list.list({ tenant: null }, aborted))
      assert.equal(b.server.health().checks.find((c) => c.name === 'suppression')?.detail, 'sqlite')
    } finally {
      await b.server.close()
    }
  })

  it('logs a bounce it cannot count', async () => {
    const file = path.join(dir, 'broken.sqlite')
    const b = await boot(dir, { sqlite: { path: file } })
    try {
      const other = new DatabaseSync(file)
      other.exec('DROP TABLE suppression_bounces')
      other.close()
      bounce(null, 'd@x.example', 550, '5.1.1', 'invalid_recipient')
      await waitFor(() => b.records.some((r) => /could not count the bounce of d@x\.example/.test(r.msg)), 'warning')
    } finally {
      await b.server.close()
    }
  })

  it('takes ARF reports to the FBL address as complaints and publishes them', async () => {
    const b = await boot(dir)
    const seen: FblChannels['haraka:fbl:report'][] = []
    const onReport = (m: unknown) => void seen.push(m as FblChannels['haraka:fbl:report'])
    diagnostics_channel.subscribe('haraka:fbl:report', onReport)
    try {
      const out = await deliver(b, fixture('base64-original.eml'))
      assert.match(out[5] as string, /^250 2\.0\.0 Feedback report received/)
      assert.equal((await b.list.check(null, ['jane.doe@mail.receiver.example']))[0]?.reason, 'complaint')
      assert.equal(seen[0]?.report.txn, '6F0C2A3E-1B7D-4C55-9A10-2E8B3C4D5E6F.1')
      assert.equal(seen[0]?.tenant, null)
      // a not-spam report is published but adds nothing
      const notSpam = fixture('headers-only.eml').replace('Feedback-Type: fraud', 'Feedback-Type: not-spam')
      await deliver(b, notSpam)
      assert.deepEqual(await b.list.check(null, ['joe@mail.receiver.example']), [null])
      assert.equal(seen[1]?.report.feedbackType, 'not-spam')
      // a reporter's own type, no agent, no recipient, nothing of ours: counted as other, published
      const own = [
        'Content-Type: multipart/report; report-type=feedback-report; boundary=b',
        '',
        '--b',
        'Content-Type: message/feedback-report',
        '',
        'Feedback-Type: opt-out',
        '--b--',
      ].join('\r\n')
      assert.match((await deliver(b, own))[5] as string, /^250 /)
      assert.match(
        b.records.map((r) => r.msg).join('\n'),
        /feedback report opt-out from unknown agent: recipient redacted\n/,
      )
      // the report is read up to MAX_REPORT_BYTES
      const big = fixture('redacted.eml').replace('Buy things.', `Buy things.\r\n${'x'.repeat(76)}\r\n`.repeat(20_000))
      assert.match((await deliver(b, big))[5] as string, /^250 /)
      assert.equal(seen.at(-1)?.report.messageId, 'offer-42@sender.example')
      // another address is not the plugin's
      assert.match((await deliver(b, own, 'someone@remote.example'))[3] as string, /^550 /)
      assert.match((await deliver(b, own, 'someone@sender.example'))[5] as string, /^451 /)
      // with the defaults one hard bounce suppresses, for good
      bounce(null, 'gone@x.example', 550, '5.1.1', 'invalid_recipient')
      const [gone] = await waitFor(async () => {
        const got = await b.list.check(null, ['gone@x.example'])
        return got[0] ? got : null
      }, 'the bounce entry')
      assert.equal(gone?.expires, null)
      // what is not a report is accepted and dropped
      assert.match((await deliver(b, 'Subject: hello\r\n\r\nnot a report\r\n'))[5] as string, /^250 /)
      const metrics = (await (await fetch(`${b.http}/api/v1/metrics`)).text())
        .split('\n')
        .filter((l) => l.startsWith('haraka_fbl'))
        .join('\n')
      assert.match(metrics, /haraka_fbl_reports_total\{type="abuse"\} 2/)
      assert.match(metrics, /haraka_fbl_reports_total\{type="not-spam"\} 1/)
      assert.match(metrics, /haraka_fbl_reports_total\{type="invalid"\} 1/)
      assert.match(metrics, /haraka_fbl_reports_total\{type="other"\} 1/)
    } finally {
      diagnostics_channel.unsubscribe('haraka:fbl:report', onReport)
      await b.server.close()
    }
  })

  it('takes the valid recipients of a report one of whose recipients is no target', async () => {
    const b = await boot(dir)
    try {
      const report = [
        'Content-Type: multipart/report; report-type=feedback-report; boundary=b',
        '',
        '--b',
        'Content-Type: message/feedback-report',
        '',
        'Feedback-Type: abuse',
        'Removal-Recipient: user@localhost',
        'Original-Rcpt-To: <kept@x.example>',
        '--b--',
      ].join('\r\n')
      assert.match((await deliver(b, report))[5] as string, /^250 /)
      assert.equal((await b.list.check(null, ['kept@x.example']))[0]?.reason, 'complaint')
      assert.match(b.records.map((r) => r.msg).join('\n'), /complaint for user@localhost not added: /)
    } finally {
      await b.server.close()
    }
  })
})

describe('suppression service configuration', () => {
  let dir: string
  before(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-suppression-cfg-'))
  })
  after(() => fsp.rm(dir, { recursive: true, force: true }))

  it('takes reports without the service, adding nothing', async () => {
    const b = await boot(dir, {}, { services: ['smtp'] })
    try {
      assert.match((await deliver(b, fixture('base64-original.eml')))[5] as string, /^250 /)
      assert.ok(b.records.some((r) => /suppression service is not in config\/services/.test(r.msg)))
    } finally {
      await b.server.close()
    }
  })

  it('needs a Postgres url for store = postgres', async () => {
    await assert.rejects(boot(dir, { main: { store: 'postgres' } }), /needs \[postgres\] url/)
  })

  it('keeps the list in Postgres when the queue is there', async () => {
    const url = await pgServer.url()
    const queueSchema = freshSchema()
    const listSchema = freshSchema()
    const b = await boot(
      dir,
      { postgres: { schema: listSchema } },
      { queue: { main: { store: 'postgres' }, postgres: { url, schema: queueSchema }, bodies: { dir } } },
    )
    try {
      assert.equal(b.server.health().checks.find((c) => c.name === 'suppression')?.detail, 'postgres')
      await b.list.add({ tenant: null, target: 'pg@x.example', reason: 'manual', source: 'admin' })
      assert.equal((await b.list.check(null, ['pg@x.example']))[0]?.source, 'admin')
    } finally {
      await b.server.close()
      await dropSchema(url, queueSchema)
      await dropSchema(url, listSchema)
    }
  })
})

describe('hardBounce', () => {
  it('counts 5xx replies whose category is listed', () => {
    const r = (code: number, category?: BounceCategory) => ({
      reply: { code, lines: [] },
      ...(category && { category }),
    })
    const hard: readonly BounceCategory[] = ['invalid_recipient']
    assert.equal(hardBounce(r(550, 'invalid_recipient'), hard), true)
    assert.equal(hardBounce(r(552, 'mailbox_full'), hard), false)
    assert.equal(hardBounce(r(552, 'mailbox_full'), [...hard, 'mailbox_full']), true)
    assert.equal(hardBounce(r(450, 'invalid_recipient'), hard), false)
    assert.equal(hardBounce(r(550), hard), false)
  })
})

describe('suppression.ini [bounce] categories', () => {
  it('is invalid_recipient by default and refuses a name that is no category', async () => {
    const defaults = await suppressionSchema['~standard'].validate({})
    assert.deepEqual('value' in defaults && defaults.value.bounce.categories, ['invalid_recipient'])
    assert.throws(
      () => bounceCategories(['invalid_recipient', 'bounced']),
      /\[bounce\] categories: no category 'bounced'/,
    )
    assert.deepEqual(bounceCategories(['mailbox_full', 'invalid_recipient']), ['mailbox_full', 'invalid_recipient'])
  })
})
