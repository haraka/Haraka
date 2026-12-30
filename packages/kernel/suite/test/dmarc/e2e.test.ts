import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { waitFor } from '@haraka/testing'
import { dmarcServiceRef } from '../../src/dmarc/service.ts'
import { storeMaintenanceRef } from '../../src/store-maintenance.ts'
import { type Bed, startBed } from '../idn/support/bed.ts'
import { basic, jmap, waitForMail } from '../idn/support/jmap.ts'
import { SmtpClient } from '../idn/support/wire.ts'
import { gzipMail, reportMail, xmlFixture, zipMail } from './support.ts'
import { gzipSync } from 'node:zlib'

/** The real suite: a report sent over SMTP to the rua address of a domain with reports on. */
const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
const until = <T>(
  check: () => T | undefined | null | false | PromiseLike<T | undefined | null | false>,
  what: string,
) => waitFor(check, what, { intervalMs: 50 })
const FOLDER = 'DMARC reports'
let bed: Bed
let accountId = ''
const states: Record<string, string>[] = []
let stream: ReadableStreamDefaultReader<Uint8Array>

const api = (path: string) => bed.operator.raw('GET', `/directory/domains/suite.test/dmarc/${path}`)
// biome-ignore lint/suspicious/noExplicitAny: an answer is read by path, whatever the route
type Json = Record<string, any>
const json = async (path: string) => (await api(path)).json() as Promise<Json>

async function send(rcpt: string, message: string): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    assert.match((await c.cmd('MAIL FROM:<noreply@reporter.example.net>')).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<${rcpt}>`)).text, /^250 /)
    assert.match((await c.data(message)).text, /^250 /)
  } finally {
    c.close()
  }
}

const withRcpt = (mail: Buffer, to = 'postmaster@suite.test') => mail.toString().replace('dmarc@example.com', to)
const report = (name = 'google', to?: string) =>
  withRcpt(
    gzipMail(name === 'wrong-policy-domain' ? xmlFixture(name) : asSuite(name), {
      subject: 'Report Domain: suite.test Submitter: reporter.example.net Report-ID: <e2e>',
    }),
    to,
  )
const asSuite = (name: string) =>
  Buffer.from(
    xmlFixture(name)
      .toString()
      .replaceAll('<domain>example.com</domain>', '<domain>suite.test</domain>')
      .replaceAll('<header_from>example.com</header_from>', '<header_from>suite.test</header_from>'),
  )

interface Email {
  subject: string
  keywords: Record<string, boolean>
  mailboxIds: Record<string, boolean>
}
async function mailboxes(): Promise<{ names: Record<string, string>; emails: Email[] }> {
  const [boxes, emails] = await jmap(bed, ALICE, [
    ['Mailbox/get', { accountId, properties: ['name'] }, 'm'],
    ['Email/query', { accountId }, 'q'],
    [
      'Email/get',
      {
        accountId,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['subject', 'keywords', 'mailboxIds'],
      },
      'g',
    ],
  ]).then(([m, , g]) => [m, g] as const)
  return {
    names: Object.fromEntries((boxes[1].list as { id: string; name: string }[]).map((b) => [b.id, b.name])),
    emails: emails[1].list as Email[],
  }
}
const inFolder = async (name: string) => {
  const { names, emails } = await mailboxes()
  return emails.filter((e) => Object.keys(e.mailboxIds).some((id) => names[id] === name))
}

before(async () => {
  bed = await startBed({ files: { 'dmarc_reports.ini': '[main]\nenabled=true\n' } })
  bed.zone.publish('_dmarc.suite.test', 'TXT', 'v=DMARC1; p=none; rua=mailto:postmaster@suite.test!10m')
  assert.equal(
    (await bed.operator.raw('PUT', '/directory/domains/suite.test', { kind: 'local', dmarcReports: true })).status,
    200,
  )
  const session = (await (
    await fetch(`${bed.url}/.well-known/jmap`, { headers: { authorization: basic(ALICE) } })
  ).json()) as {
    primaryAccounts: Record<string, string>
  }
  accountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
  const res = await fetch(`${bed.url}/jmap/eventsource?types=*&closeafter=no&ping=0`, {
    headers: { authorization: basic(ALICE) },
  })
  stream = (res.body as ReadableStream<Uint8Array>).getReader()
  void (async () => {
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await stream.read().catch(() => ({ done: true, value: undefined }))
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      for (const m of buffer.matchAll(/^data: (.*)$/gm)) {
        const changed = (JSON.parse(m[1] as string) as { changed?: Record<string, Record<string, string>> }).changed
        if (changed?.[accountId]) states.push(changed[accountId] as Record<string, string>)
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2)
    }
  })()
})
after(async () => {
  await stream.cancel().catch(() => undefined)
  await bed.close()
})

describe('a report sent to the rua address', () => {
  test('is stored, filed as read in its own folder, announces no new mail, and the API reads it', async () => {
    await send('postmaster@suite.test', report())
    await until(async () => (await inFolder(FOLDER)).length === 1, 'the report in its folder')
    const [filed] = await inFolder(FOLDER)
    assert.deepEqual(filed?.keywords, { $seen: true })
    assert.equal((await mailboxes()).emails.filter((e) => e.subject?.includes('Report-ID')).length, 1)
    assert.equal((await inFolder('Inbox')).length + (await inFolder('INBOX')).length, 0)
    const summary = await json('summary?days=3650')
    assert.equal(summary.reports, 1)
    assert.equal(summary.messages, 161)
    assert.equal((await json('reports')).items[0].authenticated, false)
    // the account's state moved (the folder has a message) but no EmailDelivery: nothing wakes a phone
    await until(() => states.length > 0, 'the stream to report the change')
    assert.ok(
      states.every((s) => !('EmailDelivery' in s)),
      JSON.stringify(states),
    )
  })

  test('mail that is not a report goes to the inbox and does announce itself', async () => {
    const before = states.length
    await send(
      'postmaster@suite.test',
      'From: a@example.net\nTo: postmaster@suite.test\nSubject: lunch\nMessage-ID: <lunch@example.net>\n\nhi\n',
    )
    const mails = await waitForMail(bed, ALICE, 2)
    assert.ok(mails.some((m) => m.subject === 'lunch'))
    await until(() => states.slice(before).some((s) => 'EmailDelivery' in s), 'an EmailDelivery state')
    assert.equal((await json('summary?days=3650')).reports, 1)
  })

  test('the same report again is filed and not stored twice', async () => {
    await send('postmaster@suite.test', report())
    await until(async () => (await inFolder(FOLDER)).length === 2, 'the second copy')
    assert.equal((await json('reports')).items.length, 1)
  })

  test('a report of a domain that is not the recipient domain is discarded and filed; one that cannot be read is a failure', async () => {
    await send('postmaster@suite.test', report('wrong-policy-domain'))
    const gz = gzipSync(xmlFixture('google'))
    await send(
      'postmaster@suite.test',
      withRcpt(
        reportMail(
          { type: 'application/gzip', filename: 'r.gz', data: gz.subarray(0, gz.length - 20) },
          { subject: 'Report-ID: <broken>' },
        ),
      ),
    )
    await until(async () => (await inFolder(FOLDER)).length === 4, 'both in the folder')
    assert.equal((await json('reports')).items.length, 1)
    const failures = await bed.server.services.get(dmarcServiceRef).store.failures('suite.test', 10)
    assert.equal(failures.length, 1)
    assert.match(failures[0]?.reason ?? '', /^bad-gzip: /)
  })

  test('a second report is stored and the summary adds up', async () => {
    await send('postmaster@suite.test', withRcpt(zipMail(asSuite('yahoo'), { subject: 'Report-ID: <yahoo>' })))
    await until(async () => (await json('reports')).items.length === 2, 'the second report')
    const summary = await json('summary?days=3650')
    assert.equal(summary.messages, 161 + 13)
    assert.equal((await json('sources?days=3650')).items[0].ip, '203.0.113.7')
  })

  test('with the domain switch off, the next report goes to the inbox and nothing is stored', async () => {
    assert.equal(
      (await bed.operator.raw('PUT', '/directory/domains/suite.test', { kind: 'local', dmarcReports: false })).status,
      200,
    )
    await send('postmaster@suite.test', report('ipv6'))
    await until(
      async () =>
        (await mailboxes()).emails.some(
          (e) => e.subject?.includes('Report-ID: <e2e>') && Object.keys(e.keywords).length === 0,
        ),
      'the report in the inbox',
    )
    assert.equal((await json('reports')).items.length, 2)
  })

  test('the daily housekeeping job removes the reports past keep_days', async () => {
    const dmarc = bed.server.services.get(dmarcServiceRef)
    const day = 86_400_000
    await dmarc.store.add(
      {
        org: 'old.example',
        reportId: 'ancient',
        email: null,
        begin: 1,
        end: Date.now() - 500 * day,
        domain: 'suite.test',
        adkim: null,
        aspf: null,
        p: 'none',
        sp: null,
        pct: null,
      },
      [],
      { authenticated: false, receivedAt: Date.now(), filedMessageId: null },
    )
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    const left = (await json('reports')).items as { org: string }[]
    assert.deepEqual(left.map((r) => r.org).sort(), ['Yahoo', 'google.com'])
  })
})
