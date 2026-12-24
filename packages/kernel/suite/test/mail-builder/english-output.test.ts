import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger } from 'haraka/core'
import { recurrenceExpander } from '#groupware'
import { passwordNotice } from '../../src/auth/notice.ts'
import { backupNotice } from '../../src/backup/alerts.ts'
import { BookingEngine } from '../../src/booking/engine.ts'
import { readPage } from '../../src/booking/pages.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'
import { imipMail } from '../../src/dav/scheduling/scheduler.ts'
import { dnsblNotice } from '../../src/onboard/dnsbl-mail.ts'
import { ALICE, type Harness, harness, type Json, message, only, USING } from '../jmap/support.ts'
import { mail, setup } from '../lists/support.ts'

// What the hand-written mail generators write for English input, one entry per scenario. The file was captured before
// the generators moved onto the shared builder; each later change to it is a deliberate change to the English output.
const GOLDEN = new URL('./english-output.json', import.meta.url)
const expected: Record<string, string> = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) : {}
const actual: Record<string, string> = {}

/** Replaces what the generators draw at random: Message-ID tails and MIME boundaries. */
const stable = (raw: Uint8Array | string): string =>
  Buffer.from(raw)
    .toString()
    .replace(/=_[0-9a-f]{24}/g, '=_BOUNDARY')
    .replace(/(Message-ID: <booking\.\d+\.)[0-9a-f]{12}@/g, '$1RANDOM@')
    .replace(/(Message-ID: <)[0-9a-f]{24}@/g, '$1RANDOM@')
    .replace(/(confirm-|\?t=)[0-9a-f]{32}/g, '$1TOKEN')
    .replace(/(approve|reject)-[0-9a-f]{16}-[0-9a-f]{20}/g, '$1-ID-MAC')

const check = (name: string, raw: Uint8Array | string) => {
  actual[name] = stable(raw)
  if (!process.env.GOLDEN_WRITE) assert.equal(actual[name], expected[name], name)
}

after(() => {
  if (process.env.GOLDEN_WRITE) fs.writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`)
})

// iMIP mail wrote the Date in the server's zone
process.env.TZ = 'UTC'

const date = new Date(Date.UTC(2026, 11, 24, 15, 30, 5))
const me = 'mail.example.test'

describe('operator and account notices', () => {
  it('password notice', () => {
    const base = { me, to: 'alice@example.test', login: 'alice@example.test', date, messageId: `<password.1@${me}>` }
    check('password-revoked', passwordNotice({ ...base, appPasswordsRevoked: true }))
    check('password-kept', passwordNotice({ ...base, appPasswordsRevoked: false }))
  })

  it('backup alerts', () => {
    const base = { me, date, messageId: `<backup.1@${me}>` }
    const to = ['ops@example.test', 'ops2@example.test']
    check('backup-failed', backupNotice({ ...base, to, kind: 'failed', detail: 'disk full: café\nsecond' }))
    check('backup-recovered', backupNotice({ ...base, to: ['ops@example.test'], kind: 'recovered', detail: 'ok' }))
  })

  it('blocklist alerts', () => {
    const listed = {
      address: '192.0.2.7',
      list: 'zen.example',
      listed: true,
      answers: ['127.0.0.2', '127.0.0.4'],
      meanings: ['spam source', null],
      delist: 'https://zen.example/remove',
    }
    const gone = { address: '192.0.2.8', list: 'zen.example', listed: false, answers: [], meanings: [], delist: null }
    const base = { me, to: ['ops@example.test', 'ops2@example.test'], date, messageId: `<dnsbl.1@${me}>` }
    check('dnsbl-one', dnsblNotice({ ...base, changes: [listed] }))
    check('dnsbl-many', dnsblNotice({ ...base, changes: [listed, gone, { ...gone, address: '192.0.2.9' }] }))
  })
})

describe('iMIP mail', () => {
  const ical = new TextEncoder().encode('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')
  const base = {
    from: 'alice@example.test',
    to: 'bob@example.test',
    method: 'REQUEST',
    summary: 'Planning',
    ical,
    messageId: `<imip.1@${me}>`,
    date: date.getTime(),
  }
  it('writes the summary part and the calendar part', () => {
    check('imip-request', imipMail(base))
    check('imip-cancel-sender', imipMail({ ...base, method: 'CANCEL', sender: 'assistant@example.test' }))
    check('imip-accented', imipMail({ ...base, summary: 'Réunion' }))
    check(
      'imip-long',
      imipMail({ ...base, summary: 'Quarterly planning review for the whole product group '.repeat(2) }),
    )
    check('imip-line-break', imipMail({ ...base, summary: 'A\r\nBcc: x@example.test' }))
  })
})

describe('list notices', () => {
  const sentBy = async (open: Awaited<ReturnType<typeof setup>>) => open.sent.map((m) => open.text(m)).join('\n=====\n')
  it('confirmation, help and moderation notices', async () => {
    const sub = await setup({ owners: ['owner@example.com'] })
    await sub.deliver(mail({ From: 'new@else.test' }), 'subscribe', 'new@else.test')
    check('list-confirm-subscribe', await sentBy(sub))
    await sub.close()
    const unsub = await setup()
    await unsub.deliver(mail({ From: 'bob@remote.test' }), 'unsubscribe', 'bob@remote.test')
    check('list-confirm-unsubscribe', await sentBy(unsub))
    await unsub.close()
    const help = await setup({ description: 'The team' })
    await help.deliver(mail({ From: 'q@else.test' }), 'help', 'q@else.test')
    check('list-help', await sentBy(help))
    await help.close()
    const held = await setup({ moderators: ['mod@example.com'] })
    await held.deliver(mail({ From: 'eve@else.test', Subject: 'Buy' }), null, 'eve@else.test')
    check('list-held', await sentBy(held))
    await held.close()
  })
})

describe('booking owner notice', () => {
  const A = ALICE.accountId
  const NOW = Date.UTC(2026, 2, 2, 6, 0)
  const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
  const BOOKING = ['urn:ietf:params:jmap:core', 'https://harakamail.com/jmap/booking']
  let h: Harness
  let kv: ReturnType<typeof createMemoryKv>
  let registry: SlugRegistry
  before(async () => {
    kv = createMemoryKv({ now: () => NOW, monotonic: () => 0 })
    let store: Harness['store'] | undefined
    registry = new SlugRegistry(
      () => kv,
      async (ref, slug) => (await readPage(store as Harness['store'], ref.account as never, ref.page))?.slug === slug,
    )
    h = await harness({
      now: () => NOW,
      server: { schedule: async () => null, booking: { registry, allowed: async () => true } },
    })
    store = h.store
  })
  after(async () => {
    kv.close()
    await h.close()
  })

  it('mails the owner for a booking, a move and a cancellation', async () => {
    const mailed: string[] = []
    const engine = new BookingEngine({
      store: h.store,
      groupware: h.groupware,
      expander: recurrenceExpander,
      registry,
      kv: () => kv,
      owner: async (account) => (account === A ? ALICE : null),
      call: (p, request, signal) => h.jmap.call(p, request, signal),
      mail: async (_to, message) => {
        mailed.push(Buffer.from(message).toString())
      },
      key: new Uint8Array(32),
      hostname: 'mail.example',
      limits: { perIp: 0, perPage: 0, openPerEmail: 0 },
      now: () => NOW,
      log: createLogger({ sinks: [] }, { scope: 'boot' }),
    })
    const calendar = (only(await h.call([['Calendar/get', { accountId: A }, 'c']], { using: CALENDARS })) as Json)
      .list[0].id
    const page = (title: string, slug: string) => ({
      slug,
      title,
      hours: { mo: [{ start: '09:00', end: '12:00' }] },
      timeZone: 'Europe/Berlin',
      minNotice: 0,
      notifyOwner: true,
      calendarId: calendar,
    })
    const created = only(
      await h.call(
        [
          [
            'BookingPage/set',
            { accountId: A, create: { a: page('Intro call', 'plain-page'), b: page('Größe', 'umlaut-page') } },
            'c',
          ],
        ],
        { using: BOOKING },
      ),
    )
    assert.ok(created.created.a && created.created.b)
    const at = (slug: string) => ({ domain: 'example.com', slug })
    const who = { ip: '192.0.2.7', base: 'https://mail.example' }
    const first = await engine.book(
      at('plain-page'),
      { start: '2026-03-02T09:00:00Z', name: 'Vera Visitor', email: 'v@remote.test' },
      who,
    )
    check('booking-created', mailed[0] as string)
    await engine.reschedule(at('plain-page'), first.token, '2026-03-02T10:00:00Z', who)
    check('booking-moved', mailed[1] as string)
    await engine.cancel(at('plain-page'), first.token, who)
    check('booking-cancelled', mailed[2] as string)
    await engine.book(
      at('umlaut-page'),
      { start: '2026-03-02T09:30:00Z', name: 'Zoë', email: 'z@remote.test', note: 'See you' },
      who,
    )
    check('booking-created-accented', mailed[3] as string)
  })
})

describe('MDN', () => {
  let h: Harness
  let identity: string
  let asking: string[]
  const A = ALICE.accountId
  const M = [...USING, 'urn:ietf:params:jmap:mdn']
  const call = (calls: unknown[][]) => h.call(calls, { using: M })
  before(async () => {
    h = await harness({ now: () => Date.UTC(2026, 11, 24, 15, 30, 5) })
    for (const [subject, id] of [
      ['World domination', 'wd@example.org'],
      ['Plans', 'plans@example.org'],
      ['Café', 'cafe@example.org'],
    ] as const)
      await h.deliver(
        message({ subject, id }).replace(
          'MIME-Version: 1.0',
          'Disposition-Notification-To: Carol <carol@example.org>\nOriginal-Recipient: rfc822; alice@example.com\nMIME-Version: 1.0',
        ),
      )
    const q = only(
      await call([['Email/query', { accountId: A, sort: [{ property: 'receivedAt', isAscending: true }] }, 'q']]),
    )
    asking = q.ids
    identity = only(await call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  const send = async (emailId: string, mdn: Json) => {
    const res = only(
      await call([
        [
          'MDN/send',
          {
            accountId: A,
            identityId: identity,
            send: { k: { forEmailId: emailId, ...mdn } },
            onSuccessUpdateEmail: { '#k': { 'keywords/$mdnsent': true } },
          },
          's',
        ],
      ]),
    )
    assert.ok(res.sent?.k, JSON.stringify(res))
    return Buffer.from(h.queue.items.at(-1)?.body as Uint8Array)
  }
  const manual = { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' }

  it('writes the receipt text, with the original attached on request', async () => {
    check('mdn-default', await send(asking[0] as string, { disposition: manual, includeOriginalMessage: true }))
    check(
      'mdn-automatic-deleted',
      await send(asking[1] as string, {
        disposition: { actionMode: 'automatic-action', sendingMode: 'mdn-sent-automatically', type: 'deleted' },
        reportingUA: 'joes-pc.example.com; Foomail 97.1',
      }),
    )
    check('mdn-accented-original-subject', await send(asking[2] as string, { disposition: manual }))
  })
})
