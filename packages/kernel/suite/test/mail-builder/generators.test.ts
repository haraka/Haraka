import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger } from 'haraka/core'
import { loadCatalogs } from 'haraka/i18n'
import { recurrenceExpander } from '#groupware'
import { passwordNotice } from '../../src/auth/notice.ts'
import { backupNotice } from '../../src/backup/alerts.ts'
import { BookingEngine } from '../../src/booking/engine.ts'
import { readPage } from '../../src/booking/pages.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'
import { imipMail } from '../../src/dav/scheduling/scheduler.ts'
import { dnsblNotice } from '../../src/onboard/dnsbl-mail.ts'
import { ALICE, type Harness, harness, type Json, message, only, USING } from '../jmap/support.ts'
import { noticeMail } from '../../src/lists/message.ts'
import { booking } from '../../src/booking/booking.i18n.ts'
import { ownerNotice } from '../../src/booking/notice.ts'
import { mail, setup } from '../lists/support.ts'
import { decodeEncodedWords, decodeQuotedPrintable, isSevenBit, mimeTree, parse } from './support.ts'

// The golden part: what the mail generators write for English input, one entry per scenario. The JSON was captured
// before the generators moved onto the shared builder; each later change to it is a deliberate change to the English
// output. The French parts feed the generators accented text and check what arrives on the wire.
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
const NOW_FR = date.getTime()
const me = 'mail.example.test'

describe('operator and account notices', () => {
  it('password notice', () => {
    const base = {
      me,
      to: 'alice@example.test',
      login: 'alice@example.test',
      date,
      messageId: `<password.1@${me}>`,
      locale: 'en' as const,
    }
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
    asking = []
    for (const [subject, id] of [
      ['World domination', 'wd@example.org'],
      ['Plans', 'plans@example.org'],
      ['Café', 'cafe@example.org'],
      ['Réunion de l’équipe : ordre du jour du premier trimestre et répartition des tâches', 'fr@example.org'],
      ['Autre', 'other@example.org'],
    ] as const) {
      await h.deliver(
        message({ subject, id }).replace(
          'MIME-Version: 1.0',
          'Disposition-Notification-To: Carol <carol@example.org>\nOriginal-Recipient: rfc822; alice@example.com\nMIME-Version: 1.0',
        ),
      )
      const ids = only(await call([['Email/query', { accountId: A }, 'q']])).ids as string[]
      asking.push(ids.find((x) => !asking.includes(x)) as string)
    }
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

  it('writes French text from the client, and an accented original Subject, as 7-bit mail', async () => {
    const sent = await send(asking[3] as string, { disposition: manual })
    assert.ok(sent.every((b) => b < 0x80))
    const subject = 'Accusé de réception : votre message « ordre du jour » a été lu par Élodie Tremblay à 14 h 30'
    const textBody = 'Bonjour,\r\nVotre message a été affiché sur l’ordinateur du destinataire.'
    const again = await send(asking[4] as string, { disposition: manual, subject, textBody })
    assert.ok(
      again.every((b) => b < 0x80),
      'no 8-bit byte',
    )
    assert.equal(shown(again, 'Subject'), subject)
    const tree = await mimeTree(again)
    const [text] = tree.root.children
    assert.equal((await tree.decoded(text as never)).toString(), textBody)
    assert.equal(shown(sent, 'Subject').startsWith('Read: Réunion de l’équipe'), true)
  })
})

/** What a mail client shows for a header. */
const shown = (raw: Uint8Array, name: string) => decodeEncodedWords(parse(raw).header(name) ?? '')

const FRENCH_TITLE = 'Équipe de développement de l’infonuagique'
const FRENCH_SUBJECT = 'Confirmation de votre abonnement à la liste de diffusion de l’équipe de développement'
const FRENCH_TEXT =
  'Bonjour,\n\nVotre demande d’abonnement à la liste a été reçue : répondez à ce message pour la confirmer.\n'

/** Header lines of one message are 7-bit, within 78 columns, and every encoded word within 75. */
function assertWellFormedHeaders(raw: Uint8Array) {
  const head = Buffer.from(raw).toString('latin1').split('\r\n\r\n')[0] as string
  assert.ok(isSevenBit(head), 'the headers are 7-bit')
  for (const line of head.split('\r\n')) {
    assert.ok(line.length <= 78, line)
    for (const word of line.match(/=\?[^?]+\?[BQ]\?[^?]*\?=/gi) ?? []) assert.ok(word.length <= 75, word)
  }
}

describe('French text through each generator', () => {
  it('password notice: a login with accents in the body', () => {
    const raw = passwordNotice({
      me,
      to: 'élodie@example.test',
      login: 'élodie@example.test',
      date,
      messageId: `<password.1@${me}>`,
      appPasswordsRevoked: true,
      locale: 'en',
    })
    assert.equal(parse(raw).header('Content-Transfer-Encoding'), 'quoted-printable')
    assert.match(
      decodeQuotedPrintable(parse(raw).body.toString().replace(/\r\n$/, '')).toString(),
      /^The password of élodie@/,
    )
  })

  it('operator alerts stay ASCII when a detail carries accents', () => {
    const raw = backupNotice({
      me,
      to: ['ops@example.test'],
      kind: 'failed',
      detail: 'échec : café',
      date,
      messageId: `<b@${me}>`,
    })
    assert.ok(raw.every((b) => b < 0x80))
    assert.equal(parse(raw).header('Content-Transfer-Encoding'), '7bit')
  })

  it('booking owner notice: a long French Subject, name, note and language', async () => {
    await loadCatalogs('fr-CA', [booking.name])
    const raw = ownerNotice({
      me: 'mail.example',
      to: 'alice@example.com',
      pageTitle: FRENCH_TITLE,
      kind: 'destroyed',
      visitor: { name: 'Zoë Gagnon-Lévesque', email: 'z@remote.test' },
      start: Date.UTC(2026, 11, 24, 19, 30),
      timeZone: 'America/Toronto',
      note: 'Je serai là à l’heure.\nÀ bientôt !',
      now: NOW_FR,
      messageId: '<booking.1@mail.example>',
      locale: 'fr-CA',
    })
    assertWellFormedHeaders(raw)
    assert.equal(shown(raw, 'Subject'), `Réservation annulée\u00a0: ${FRENCH_TITLE} avec Zoë Gagnon-Lévesque`)
    assert.equal(shown(raw, 'From').replace(/ <.*$/, ''), FRENCH_TITLE)
    assert.equal(parse(raw).header('Content-Language'), 'fr-CA')
    const tree = await mimeTree(raw)
    assert.match(
      (await tree.decoded(tree.root)).toString(),
      /Quand\u00a0: jeudi 24 décembre 2026 à 14 h 30 \(America\/Toronto\)/,
    )
    assert.match(
      (await tree.decoded(tree.root)).toString(),
      /^Réservation annulée sur votre page de réservation «\u00a0Équipe/,
    )
    assert.match(
      (await tree.decoded(tree.root)).toString(),
      /Note\u00a0:\r\nJe serai là à l’heure\.\r\nÀ bientôt !\r\n$/,
    )
  })

  it('booking owner notice: line breaks in the title or name stay inside their header', () => {
    const raw = ownerNotice({
      me: 'mail.example',
      to: 'alice@example.com',
      pageTitle: 'Intro\r\nBcc: evil@example.test',
      kind: 'created',
      visitor: { name: 'Vera\nX-Evil: 1', email: 'v@remote.test' },
      start: NOW_FR,
      timeZone: 'Etc/UTC',
      note: '',
      now: NOW_FR,
      messageId: '<booking.1@mail.example>',
      locale: 'en',
    })
    assert.deepEqual(
      parse(raw).fields.filter(([n]) => /^(bcc|x-evil)$/i.test(n)),
      [],
    )
  })

  it('list notice: a French title, Subject and text, with the title in From and List-Id', async () => {
    const raw = noticeMail({
      title: FRENCH_TITLE,
      from: 'team+owner@example.com',
      listId: 'team.example.com',
      domain: 'example.com',
      to: 'new@else.test',
      subject: FRENCH_SUBJECT,
      text: FRENCH_TEXT,
      now: NOW_FR,
      auto: 'auto-replied',
      replyTo: 'team+confirm-abc@example.com',
      language: 'fr-CA',
    })
    assertWellFormedHeaders(raw)
    assert.equal(shown(raw, 'Subject'), FRENCH_SUBJECT)
    assert.equal(shown(raw, 'From').replace(/ <.*$/, ''), FRENCH_TITLE)
    assert.equal(shown(raw, 'List-Id').replace(/ <.*$/, ''), FRENCH_TITLE)
    assert.equal(parse(raw).header('Reply-To'), '<team+confirm-abc@example.com>')
    assert.equal(parse(raw).header('Content-Language'), 'fr-CA')
    const tree = await mimeTree(raw)
    assert.equal((await tree.decoded(tree.root)).toString(), FRENCH_TEXT.replace(/\n/g, '\r\n'))
  })

  it('list notices through the engine: a French list title and a French held post', async () => {
    const s = await setup({ moderators: ['mod@example.com'], owners: ['owner@example.com'] })
    await s.deliver(
      mail({ From: 'eve@else.test', Subject: 'Réunion de l’équipe : ordre du jour' }),
      null,
      'eve@else.test',
    )
    const [first] = s.sent
    assert.ok(first)
    assert.ok(
      Buffer.from(first.bytes).every((b) => b < 0x80),
      'the notice is 7-bit',
    )
    const tree = await mimeTree(first.bytes)
    assert.match((await tree.decoded(tree.root)).toString(), /^Subject: Réunion de l’équipe : ordre du jour\r$/m)
    await s.close()
  })

  it('iMIP mail: a long French summary in the Subject and the summary part', async () => {
    const summary = 'Réunion de planification de l’équipe : revue des échéanciers du premier trimestre'
    const raw = imipMail({
      from: 'alice@example.test',
      to: 'bob@example.test',
      method: 'REQUEST',
      summary,
      ical: new TextEncoder().encode('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'),
      messageId: `<imip.1@${me}>`,
      date: NOW_FR,
    })
    assertWellFormedHeaders(raw)
    assert.equal(shown(raw, 'Subject'), `Invitation: ${summary}`)
    assert.ok(raw.every((b) => b < 0x80))
    const tree = await mimeTree(raw)
    assert.equal((await tree.decoded(tree.root.children[0] as never)).toString(), `Invitation: ${summary}\r\n`)
  })
})

describe('Date headers', () => {
  it('no generator writes the obsolete GMT zone', () => {
    for (const [name, raw] of Object.entries(actual)) {
      for (const date of (raw.split('\r\n\r\n')[0] as string).match(/^Date: .*$/gm) ?? [])
        assert.match(date, /^Date: \w{3}, \d{2} \w{3} \d{4} \d\d:\d\d:\d\d [+-]\d{4}$/, name)
    }
  })
})
