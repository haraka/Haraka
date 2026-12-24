import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { type SieveAction, type SieveInput, toAddress } from '#deliver'
import { decodeWords, messageIndexer } from '@haraka/message-index'
import { logger, memoryStore } from '../deliver/support/harness.ts'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import { notifyMessage, type OutgoingMessage, SieveMessage, vacationReply } from '@haraka/sieve'
import {
  createNotifyLimiter,
  createQueueSender,
  createSieveRunner,
  defaultSpam,
  defaultVirus,
  metadataScriptStore,
  metadataTrackingStore,
} from '#sieve'
import { srsForward, srsLookup, srsReverse } from 'haraka/queue'
import { dkimKey, memoryKeyStore } from 'haraka/outbound'
import { quotedPrintable, textEntity, vacationRefusal } from '../../../../protocols/sieve/src/vacation.ts'

const ALICE = 'alice' as AccountId

const { log: LOG, lines: LINES } = logger()

function input(text: string, extra: Partial<SieveInput> = {}): SieveInput {
  const bytes = new TextEncoder().encode(text)
  const b = messageIndexer.builder()
  b.push(bytes)
  return {
    account: ALICE,
    log: LOG,
    envelope: { from: toAddress('sender@remote.example'), to: toAddress('alice@example.com') },
    index: b.end({ blob: 'x' as never, internalDate: 0 }),
    body: () =>
      new ReadableStream({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      }),
    findings: {},
    ...extra,
  }
}

const MAIL = 'From: sender@remote.example\r\nTo: alice@example.com\r\nSubject: hi\r\n\r\nbody\r\n'

function runner(extra: Partial<Parameters<typeof createSieveRunner>[0]> = {}) {
  const store = memoryStore()
  const sent: OutgoingMessage[] = []
  const r = createSieveRunner({
    scripts: metadataScriptStore(store),
    store,
    me: 'mx.example.com',
    send: async (m) => {
      sent.push(m)
    },
    ...extra,
  })
  return { r, store, lines: LINES, sent }
}

describe('refusal: the Sieve check before acceptance', () => {
  const script = (source: string) => ({ id: 'main', source })
  it('finds reject and ereject without sending or tracking anything', async () => {
    const { r, sent, store } = runner()
    await store.ensureAccount(ALICE)
    // RFC 7352 duplicate tracking is a side effect too: a second check sees the message as new again
    const once = 'require ["reject", "duplicate"]; if not duplicate { reject "Go away."; }'
    assert.deepEqual(await r.refusal(script(once), input(MAIL)), { action: 'reject', reason: 'Go away.' })
    assert.deepEqual(await r.refusal(script(once), input(MAIL)), { action: 'reject', reason: 'Go away.' })
    assert.deepEqual(await r.refusal(script('require "ereject"; ereject "No.";'), input(MAIL)), {
      action: 'ereject',
      reason: 'No.',
    })
    assert.equal(await r.refusal(script('keep;'), input(MAIL)), null)
    assert.equal(await r.refusal({ id: '', source: '' }, input(MAIL)), null)
    assert.deepEqual(sent, [])
  })
})

describe('scanner findings', () => {
  it('maps spam notes to a likelihood', () => {
    assert.equal(defaultSpam({}), null)
    assert.equal(defaultSpam({ rspamd: { score: 15, required_score: 15 } }), 70)
    assert.equal(defaultSpam({ rspamd: { score: 100, required: 10 } }), 100)
    assert.equal(defaultSpam({ rspamd: { is_spam: true } }), 90)
    assert.equal(defaultSpam({ spamassassin: { hits: -2, required: 5 } }), 0)
    assert.equal(defaultSpam({ spamassassin: { flag: 'No' } }), 10)
    assert.equal(defaultSpam({ spam: true }), 90)
    assert.equal(defaultSpam({ spam: false }), 10)
  })
  it('maps virus notes', () => {
    assert.equal(defaultVirus({}), 0)
    assert.equal(defaultVirus({ clamd: { found: 'Eicar' } }), 5)
    assert.equal(defaultVirus({ clamd: {} }), 1)
    assert.equal(defaultVirus({ virus: true }), 5)
    assert.equal(defaultVirus({ virus: false }), 1)
  })
})

describe('createSieveRunner', () => {
  it('uses findings, mailboxes, special-use and global scripts', async () => {
    const { r, store } = runner({ globalScript: async (n) => (n === 'g' ? 'require "fileinto"; fileinto "G";' : null) })
    await store.ensureAccount(ALICE)
    const out = await r.evaluate(
      `require ["spamtest", "relational", "comparator-i;ascii-numeric", "fileinto", "mailbox", "special-use", "include", "environment"];
if spamtest :value "ge" :comparator "i;ascii-numeric" "8" { fileinto "spam"; }
if mailboxexists ["INBOX", "inbox"] { fileinto "has-inbox"; }
if mailboxexists "Nope" { fileinto "nope"; }
if specialuse_exists "\\\\Junk" { fileinto "junk"; }
if specialuse_exists "INBOX" "\\\\Junk" { fileinto "inbox-junk"; }
if environment "host" "mx.example.com" { fileinto "host"; }
include :global "g";
include :global :optional "missing";`,
      input(MAIL, { findings: { rspamd: { score: 20, required_score: 15 } } }),
    )
    assert.deepEqual(
      out.map((a) => (a.action === 'fileinto' ? a.mailbox : a.action)),
      ['spam', 'has-inbox', 'junk', 'host', 'G'],
    )
  })
  it('a compile error and a run on an unknown account', async () => {
    const { r } = runner()
    await assert.rejects(r.evaluate('if {', input(MAIL)), /does not compile/)
    // mailbox tests on an account that has no mailboxes yet
    const out = await r.evaluate(
      'require ["mailbox", "fileinto"]; if mailboxexists "INBOX" { fileinto "x"; }',
      input(MAIL, { account: 'nobody' as AccountId }),
    )
    assert.deepEqual(out, [{ action: 'keep', flags: [] }])
  })
  it('returns the edited message first when editheader changed the header', async () => {
    const { r } = runner()
    const out = await r.evaluate('require "editheader"; addheader "X-Seen" "yes";', input(MAIL))
    assert.equal(out[0]?.action, 'edit')
    const edit = out[0] as Extract<SieveAction, { action: 'edit' }>
    assert.match(await new Response(await edit.open()).text(), /^X-Seen: yes\r\nFrom:/)
    assert.deepEqual(out.slice(1), [{ action: 'keep', flags: [] }])
  })
  it('compiles each source once and honours offered extensions', async () => {
    const { r } = runner({ extensions: ['fileinto'] })
    await assert.rejects(r.evaluate('require "vacation"; vacation "x";', input(MAIL)), /unsupported extension/)
    for (let i = 0; i < 260; i++) await r.evaluate(`# ${i}\nkeep;`, input(MAIL))
  })
  it('logs a failed send and does not track it', async () => {
    const { r, lines } = runner({
      send: async () => {
        throw new Error('queue down')
      },
    })
    await r.evaluate('require "vacation"; vacation "away";', input(MAIL))
    assert.ok(lines.some((l) => l.includes('vacation to sender@remote.example failed')))
  })
  it('does not notify about auto-submitted mail and ignores JMAP vacation when disabled', async () => {
    const { r, sent, store } = runner({ jmapVacation: false })
    await r.evaluate(
      'require "enotify"; notify "mailto:a@b.example";',
      input(`Auto-Submitted: auto-replied\r\n${MAIL}`),
    )
    assert.equal(sent.length, 0)
    assert.equal(await r.script(ALICE), null)
    await store.ensureAccount(ALICE)
    assert.equal(await r.script(ALICE), null)
  })
  it('rate-limits the notifications of each account', async () => {
    let clock = 0
    const notifyLimiter = createNotifyLimiter({ perAccount: 2, windowMs: 1000 }, () => clock)
    const { r, sent, lines } = runner({ notifyLimiter, jmapVacation: false })
    const notify = 'require "enotify"; notify "mailto:a@b.example";'
    for (let i = 0; i < 3; i++) await r.evaluate(notify, input(MAIL))
    assert.equal(sent.length, 2)
    assert.ok(lines.some((l) => l.includes('notify mailto:a@b.example: not sent (rate limit)')))
    clock = 1000
    await r.evaluate(notify, input(MAIL))
    assert.equal(sent.length, 3)
    const bob = 'bob' as AccountId
    assert.deepEqual([notifyLimiter(bob), notifyLimiter(bob), notifyLimiter(bob)], [true, true, false])
    // the oldest windows go once 10 000 accounts have one: bob's starts over
    for (let i = 0; i < 10_000; i++) notifyLimiter(`a${i}` as AccountId)
    assert.equal(notifyLimiter(bob), true)
  })
  it('JMAP vacation dates, disabled and empty objects', async () => {
    let clock = Date.parse('2026-11-29T00:00:00Z')
    const { r, sent, store } = runner({ now: () => clock })
    await store.ensureAccount(ALICE)
    const set = async (v: Record<string, unknown>) => {
      const s = await store.open(ALICE)
      await s.setMetadata(null, [
        {
          name: '/private/vendor/haraka/jmap/vacationresponse/singleton',
          value: new TextEncoder().encode(JSON.stringify(v)),
        },
      ])
      await s.close()
    }
    for (const v of [
      { isEnabled: false, textBody: 'x' },
      { isEnabled: true, textBody: 'x', fromDate: '2026-12-01T00:00:00Z' },
      { isEnabled: true, textBody: 'x', toDate: '2026-11-01T00:00:00Z' },
      { isEnabled: true },
      { isEnabled: true, textBody: 'x', destroyed: true },
    ]) {
      await set(v)
      assert.equal(await r.script(ALICE), null, JSON.stringify(v))
    }
    await set({ isEnabled: true, htmlBody: '<b>away</b>', toDate: '2026-12-01T00:00:00Z' })
    const script = await r.script(ALICE)
    assert.ok(script)
    await r.run(script, input(MAIL))
    assert.equal(sent.length, 1)
    assert.match(new TextDecoder().decode(sent[0]?.bytes), /Subject: Auto: hi/)
    clock += 1
  })
})

describe('French text in Sieve mail through the runner', () => {
  const FRENCH = 'Je suis absent jusqu’au 5 janvier : votre message sera lu à mon retour, merci de votre patience'
  it('sends a vacation reply and a notification as 7-bit mail with decodable headers', async () => {
    const { r, sent, store } = runner()
    await store.ensureAccount(ALICE)
    const script = `require ["vacation", "enotify"];
vacation :subject "${FRENCH}" "Bonjour,\r\nJe suis à l’extérieur de la ville.";
notify :message "${FRENCH}" "mailto:phone@example.com";`
    await r.evaluate(script, input(MAIL))
    assert.equal(sent.length, 2)
    for (const m of sent) {
      const text = new TextDecoder('latin1').decode(m.bytes)
      assert.ok(
        m.bytes.every((b) => b < 0x7f && (b >= 0x20 || b === 0x09 || b === 0x0a || b === 0x0d)),
        `${m.kind} is 7-bit`,
      )
      const subject = /^Subject: (.*(?:\r\n .*)*)\r\n/m.exec(text)?.[1] as string
      assert.equal(decodeWords(subject.replaceAll('\r\n ', '')), FRENCH)
    }
  })
})

describe('tracking store', () => {
  it('expires, refreshes and caps entries', async () => {
    let clock = 1000
    const store = memoryStore()
    const t = metadataTrackingStore(store, { now: () => clock, maxEntries: 2 })
    await t.record(ALICE, [])
    await t.record(ALICE, [{ id: 'a', expiresAt: 2000, refresh: true }])
    assert.equal(await t.seen(ALICE, 'a'), true)
    await t.record(ALICE, [{ id: 'a', expiresAt: 9000, refresh: false }])
    clock = 2500
    assert.equal(await t.seen(ALICE, 'a'), false)
    await t.record(ALICE, [
      { id: 'b', expiresAt: 5000, refresh: true },
      { id: 'c', expiresAt: 6000, refresh: true },
      { id: 'd', expiresAt: 7000, refresh: true },
    ])
    assert.equal(await t.seen(ALICE, 'b'), false)
    assert.equal(await t.seen(ALICE, 'd'), true)
    await Promise.all([
      t.record(ALICE, [{ id: 'e', expiresAt: 8000, refresh: true }]),
      t.record(ALICE, [{ id: 'f', expiresAt: 8000, refresh: true }]),
    ])
    assert.equal(await t.seen(ALICE, 'f'), true)
  })
})

describe('SRS', () => {
  const opts = { secret: 's', domain: 'fwd.example', now: () => Date.parse('2026-11-29T00:00:00Z') }
  it('rewrites and reverses', () => {
    const a = srsForward('user@orig.example', opts)
    assert.match(a, /^SRS0=.{4}=..=orig\.example=user@fwd\.example$/)
    assert.equal(srsReverse(a, opts), 'user@orig.example')
    assert.equal(srsForward('', opts), '')
    assert.equal(srsForward('nodomain', opts), 'nodomain')
    assert.equal(srsForward(a, opts), a)
  })
  it('turns an SRS0 of another forwarder into SRS1 and reverses it', () => {
    const first = srsForward('user@orig.example', { ...opts, domain: 'hop1.example' })
    const second = srsForward(first, opts)
    assert.match(second, /^SRS1=.{4}=hop1\.example==.{4}=..=orig\.example=user@fwd\.example$/)
    assert.equal(srsReverse(second, opts), first)
    const third = srsForward(second.replace('@fwd.example', '@hop2.example'), opts)
    assert.match(third, /^SRS1=.{4}=hop1\.example==/)
  })
  it('marks the senders of unverified mail with a derived key', () => {
    const verified = srsForward('user@orig.example', opts)
    const unverified = srsForward('user@orig.example', opts, false)
    assert.notEqual(unverified, verified)
    assert.deepEqual(srsLookup(verified, opts), { address: 'user@orig.example', verified: true })
    assert.deepEqual(srsLookup(unverified, opts), { address: 'user@orig.example', verified: false })
    assert.equal(srsReverse(unverified, opts), 'user@orig.example')
    const s1 = srsForward(srsForward('u@o.example', { ...opts, domain: 'h.example' }), opts, false)
    assert.equal(srsLookup(s1, opts)?.verified, false)
    assert.equal(srsLookup(s1, { ...opts, secret: 'other' }), null)
  })
  it('refuses forged, foreign and expired addresses', () => {
    const a = srsForward('user@orig.example', opts)
    assert.equal(srsReverse(a.replace('user', 'other'), opts), null)
    assert.equal(srsReverse('user@elsewhere.example', opts), null)
    assert.equal(srsReverse('plain@fwd.example', opts), null)
    assert.equal(srsReverse('nodomain', opts), null)
    assert.equal(srsReverse(a, { ...opts, now: () => opts.now() + 30 * 86_400_000 }), null)
    assert.equal(srsReverse('SRS0=abcd=!!=orig.example=user@fwd.example', opts), null)
    const s1 = srsForward(srsForward('u@o.example', { ...opts, domain: 'h.example' }), opts)
    assert.equal(srsReverse(s1.replace('h.example', 'x.example'), opts), null)
  })
})

describe('response messages', () => {
  const msg = (text: string) => new SieveMessage(new TextEncoder().encode(text))
  const env = { from: 'sender@remote.example', to: 'alice@example.com' }
  const own = { owner: 'alice@example.com', own: ['alice@example.com', 'alias@example.com'], me: 'mx', now: 0 }
  const action = {
    action: 'vacation' as const,
    reason: 'Ünïcode reply that is long enough to need a soft line break somewhere around the seventy-sixth column',
    seconds: null,
    subject: null,
    from: 'Alias <alias@example.com>',
    addresses: [],
    mime: false,
    handle: 'h',
  }
  it('builds a quoted-printable vacation with the allowed :from', () => {
    const out = new TextDecoder().decode(
      vacationReply(action, msg('Subject: x\r\nReferences: <a@b>\r\nMessage-ID: <c@d>\r\n\r\n'), env, own).bytes,
    )
    assert.match(out, /^From: Alias <alias@example\.com>\r\n/)
    assert.match(out, /Subject: Auto: x\r\n/)
    assert.match(out, /References: <a@b> <c@d>\r\n/)
    assert.match(out, /quoted-printable\r\n\r\n=C3=9Cn=C3=AFcode/)
    assert.match(out, /=\r\n/)
    const noSubject = new TextDecoder().decode(
      vacationReply({ ...action, from: 'evil@other.example' }, msg('X: y\r\n\r\n'), env, own).bytes,
    )
    assert.match(noSubject, /^From: alice@example\.com\r\n/)
    assert.match(noSubject, /Subject: Automated reply\r\n/)
    // every address of :from must be the owner's; one own address does not carry a forged one
    for (const from of [
      'alias@example.com, ceo@bank.example',
      'Alias <alias@example.com>, ceo@bank.example',
      'alias@example.com, <',
      'staff: alias@example.com, ceo@bank.example;',
    ]) {
      const out = new TextDecoder().decode(vacationReply({ ...action, from }, msg('X: y\r\n\r\n'), env, own).bytes)
      assert.match(out, /^From: alice@example\.com\r\n/, from)
    }
  })
  it('quoted-printable encodes trailing space and long lines', () => {
    assert.equal(quotedPrintable('a \r\nb'), 'a=20\r\nb')
    assert.equal(quotedPrintable('x'.repeat(80)).split('\r\n').length, 2)
    assert.match(textEntity('x'.repeat(1000)), /quoted-printable/)
  })
  it('refuses automated or misaddressed mail', () => {
    assert.equal(
      vacationRefusal(msg('To: alice@example.com\r\n\r\n'), { ...env, from: 'alice@example.com' }, own.own),
      'sender is the recipient',
    )
    assert.equal(
      vacationRefusal(msg('To: alice@example.com\r\nPrecedence: list\r\n\r\n'), env, own.own),
      'precedence list',
    )
    assert.equal(vacationRefusal(msg('To: alice@example.com\r\nAuto-Submitted: no\r\n\r\n'), env, own.own), null)
  })
  it('a line break from the message or a mailto URI never adds a header to a response', () => {
    const evil = msg(
      'Subject: =?UTF-8?Q?x=0D=0ABcc:_v@evil.example?=\r\nMessage-ID: <=?UTF-8?Q?m=0D=0AX-Inj:_1?=@x>\r\nReferences: <r@x>\r\n\r\n',
    )
    const head = (bytes: Uint8Array) => {
      const text = new TextDecoder().decode(bytes)
      return text.slice(0, text.indexOf('\r\n\r\n'))
    }
    const vacation = head(
      vacationReply(
        { ...action, subject: null, from: 'Alias <alias@example.com>\r\nBcc: v@evil.example' },
        evil,
        env,
        own,
      ).bytes,
    )
    const n = notifyMessage(
      {
        action: 'notify',
        method: 'mailto:a@b.example?cc=%22c%0D%0ABcc:%20v%22@evil.example,d@e.example',
        from: null,
        importance: '2',
        options: [],
        message: null,
      },
      evil,
      env,
      own,
    )
    assert.deepEqual(n.to, ['a@b.example', 'd@e.example'])
    for (const h of [vacation, head(n.bytes)])
      for (const line of h.split('\r\n')) assert.match(line, /^([!-9;-~]+: |[ \t])/, line)
  })

  it('builds a notification with cc, importance and the original subject', () => {
    const n = notifyMessage(
      {
        action: 'notify',
        method: 'mailto:a@b.example?cc=c@d.example&subject=S&bad=%zz',
        from: null,
        importance: '3',
        options: [],
        message: null,
      },
      msg('Subject: orig\r\nMessage-ID: <m@x>\r\n\r\n'),
      { from: '', to: 'alice@example.com' },
      own,
    )
    const text = new TextDecoder().decode(n.bytes)
    assert.equal(n.from, '')
    assert.deepEqual(n.to, ['a@b.example', 'c@d.example'])
    assert.match(text, /Cc: c@d\.example\r\nSubject: S\r\n/)
    assert.match(text, /Importance: low/)
    const plain = notifyMessage(
      { action: 'notify', method: 'mailto:a@b.example', from: null, importance: '2', options: [], message: null },
      msg('X: 1\r\n\r\n'),
      env,
      own,
    )
    assert.match(new TextDecoder().decode(plain.bytes), /Subject: New mail\r\n/)
    const fromOrig = notifyMessage(
      { action: 'notify', method: 'mailto:a@b.example?', from: null, importance: '2', options: [], message: null },
      msg('Subject: orig\r\n\r\n'),
      env,
      own,
    )
    assert.match(new TextDecoder().decode(fromOrig.bytes), /Subject: orig\r\n/)
  })
})

describe('queue sender', () => {
  it('refuses when the queue is not running and routes recipients', async () => {
    const send = createQueueSender({ queue: () => undefined })
    await assert.rejects(
      send({ from: '', to: ['a@b.example'], bytes: new Uint8Array(), kind: 'notify' }, ALICE),
      /not running/,
    )
    const queue = memoryQueue()
    const routed = createQueueSender({
      queue: () => queue,
      route: (a) => ({ class: 'local', domain: a.host ?? '', transport: 'store', relay: null }),
    })
    await routed(
      {
        from: 'Alice@Example.com',
        to: ['X@Example.COM'],
        bytes: new TextEncoder().encode('X: 1\r\n\r\n'),
        kind: 'notify',
      },
      ALICE,
    )
    const [item] = (await queue.list({}, { limit: 5 })).items
    assert.equal(item?.destination.class, 'local')
    assert.deepEqual(item?.rcpts[0]?.params, {})
    // as every other queue item: the domain lower-cased, the local part kept
    assert.equal(item?.rcpts[0]?.address.format(), '<X@example.com>')
    assert.equal(item?.mailFrom.address, 'Alice@example.com')
  })

  it('signs a notification for its From domain; an IMAPSieve redirect stays as it was', async () => {
    const queue = memoryQueue()
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const send = createQueueSender({
      queue: () => queue,
      dkimKeys: () => memoryKeyStore([dkimKey('example.com', 'k1', pem)]),
    })
    const bytes = new TextEncoder().encode('From: alice@example.com\r\nTo: x@far.example\r\n\r\nhi\r\n')
    for (const kind of ['notify', 'redirect'] as const)
      await send({ from: '', to: ['x@far.example'], bytes, kind }, ALICE)
    const texts = []
    for (const i of (await queue.list({}, { limit: 5 })).items)
      texts.push(await new Response(await queue.body(i.id)).text())
    assert.deepEqual(
      texts.map((t) => t.startsWith('DKIM-Signature:')),
      [true, false],
    )
  })
})
