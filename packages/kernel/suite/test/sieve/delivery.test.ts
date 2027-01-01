// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, describe, it } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { AccountId, JsonValue, QueueId } from 'haraka/core'
import { createDeliverService, type RecipientOutcome } from '#deliver'
import type { QueueItem } from 'haraka/queue'
import { type AccountStore, createMemoryBlobStore, uidRange } from '#store'
import { memoryDirectory } from '../deliver/support/directory.ts'
import { counts, logger, makeItem, memoryStore, stored } from '../deliver/support/harness.ts'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import {
  createQueueForward,
  createQueueSender,
  createSieveRunner,
  type ForwardSeal,
  JMAP_VACATION_ENTRY,
  metadataScriptStore,
} from '#sieve'
import { srsLookup, srsReverse } from 'haraka/queue'

const SRS = { secret: 'sekrit', domain: 'example.com' }

function setup(
  extra: Partial<Parameters<typeof createSieveRunner>[0]> = {},
  seal?: ForwardSeal,
  aliases: Record<string, readonly string[]> = {},
  deliverOpts: Partial<Parameters<typeof createDeliverService>[0]> = {},
  store = memoryStore(),
) {
  const queue = memoryQueue()
  const { log, lines } = logger()
  const scripts = metadataScriptStore(store)
  let clock = Date.parse('2026-11-29T10:00:00Z')
  const now = () => clock
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com', 'a.smith@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
    ],
    aliases,
    domains: [{ name: 'example.com' }],
  })
  const runner = createSieveRunner({
    scripts,
    store,
    me: 'mx.example.com',
    now,
    send: createQueueSender({ queue: () => queue }),
    addresses: async (account) => (await directory.lookup(account))?.emails ?? [],
    ...extra,
  })
  const deliverer = createDeliverService({
    directory,
    store,
    log,
    sieve: runner,
    forward: createQueueForward({
      queue: () => queue,
      srs: { ...SRS, now, local: (d) => d === 'example.com' },
      ...(seal && { seal }),
    }),
    now,
    ...deliverOpts,
  })
  const deliver = async (
    text: string,
    rcpt = 'alice@example.com',
    from = 'sender@remote.example',
    notes?: Record<string, JsonValue>,
  ) => {
    const out = await deliverer.deliver(makeItem([rcpt], { from, ...(notes && { notes }) }), body(text))
    return out.get(rcpt) as RecipientOutcome
  }
  const queued = async () => {
    const out: { item: QueueItem; text: string }[] = []
    for (const item of (await queue.list({}, { limit: 100 })).items)
      out.push({ item, text: await new Response(await queue.body(item.id)).text() })
    return out
  }
  return {
    store,
    scripts,
    deliverer,
    deliver,
    queued,
    lines,
    runner,
    now,
    tick: (ms: number) => {
      clock += ms
    },
    activate: async (source: string, account = 'alice') => {
      const s = await scripts.put(account as AccountId, 'main', source)
      await scripts.activate(account as AccountId, s.id)
    },
  }
}

const body = (text: string) => bodyOf(new TextEncoder().encode(text))

const bodyOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })

const mail = (headers: Record<string, string> = {}, text = 'Hello.\r\n') =>
  `${Object.entries({
    From: 'Sender <sender@remote.example>',
    To: 'alice@example.com',
    Subject: 'Lunch?',
    'Message-ID': '<m1@remote.example>',
    ...headers,
  })
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n')}\r\n\r\n${text}`

describe('delivery through the Sieve runner', () => {
  it('keeps in INBOX when the account has no script', async () => {
    const s = setup()
    const o = await s.deliver(mail())
    assert.equal(o.outcome, 'stored')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
  })

  it('files into a created mailbox with flags', async () => {
    const s = setup()
    await s.activate(`require ["fileinto", "mailbox", "imap4flags", "variables"];
if header :matches "subject" "*?" { addflag "\\\\Flagged"; fileinto :create "Food/\${1}"; }`)
    const o = await s.deliver(mail())
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'Food/Lunch')
    assert.deepEqual(await counts(s.store, 'alice'), { 'Food/Lunch': 1 })
  })

  it('keeps in the INBOX a fileinto of the snoozed mailbox, by name, special use or reserved name, and logs it', async () => {
    const s = setup()
    await s.store.ensureAccount('alice' as AccountId)
    const account = await s.store.open('alice' as AccountId)
    await account.createMailbox('Later', { specialUse: ['\\Snoozed'] }, { protocol: 'admin', session: null })
    await account.close()
    for (const script of [
      'require ["fileinto", "mailbox"]; fileinto "Later";',
      'require ["fileinto", "special-use"]; fileinto :specialuse "\\\\Snoozed" "Anywhere";',
      'require ["fileinto", "mailbox"]; fileinto :create "Snoozed";',
    ]) {
      await s.activate(script)
      const o = await s.deliver(mail())
      assert.equal(o.outcome === 'stored' && o.mailbox.name, 'INBOX', script)
    }
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 3 })
    assert.equal(s.lines.filter((l) => l.includes('the snoozed mailbox takes no filed mail, kept in INBOX')).length, 3)
  })

  it("keeps a fileinto of another user's snoozed mailbox, which posting rights do not open", async () => {
    let shared: AccountStore | undefined
    const store = memoryStore()
    await store.ensureAccount('bob' as AccountId)
    const bob = await store.open('bob' as AccountId)
    const later = await bob.createMailbox('Later', { specialUse: ['\\Snoozed'] }, { protocol: 'admin', session: null })
    const s = setup(
      {},
      undefined,
      {},
      {
        shared: {
          target: async (_principal, name) => {
            if (name !== 'Other Users/bob/Later') return 'personal'
            shared = await store.open('bob' as AccountId)
            return {
              view: shared as never,
              mailbox: later.id,
              owner: { id: 'bob', account: 'bob', quota: null } as never,
            }
          },
        },
      },
      store,
    )
    await s.activate('require "fileinto"; fileinto "Other Users/bob/Later";')
    const o = await s.deliver(mail())
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'INBOX')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
    assert.deepEqual(await counts(s.store, 'bob'), {})
    assert.ok(s.lines.some((l) => l.includes('the snoozed mailbox takes no filed mail, kept')))
    await bob.close()
    await shared?.close()
  })

  describe('labels: the keyword $label.<slug> as a Sieve flag', () => {
    const flagsIn = async (s: ReturnType<typeof setup>, mailbox: string) => {
      const account = await s.store.open('alice' as AccountId)
      try {
        const box = (await account.mailboxes()).find((m) => m.name === mailbox)
        const out: string[][] = []
        for await (const page of account.fetchMeta(box?.id as never, uidRange(1, 100), ['flags'], {}))
          for (const m of page) out.push([...(m.flags ?? [])])
        return out
      } finally {
        await account.close()
      }
    }

    it('addflag labels the message in the folder it lands in, with or without a later fileinto', async () => {
      const s = setup()
      await s.activate(`require ["imap4flags"]; if header :contains "subject" "Lunch" { addflag "$label.food"; }`)
      await s.deliver(mail())
      assert.deepEqual(await flagsIn(s, 'INBOX'), [['$label.food']])
      await s.activate(
        `require ["fileinto", "mailbox", "imap4flags"]; addflag ["$label.food", "$label.team"]; fileinto :create "Food";`,
      )
      await s.deliver(mail({ 'Message-ID': '<m2@remote.example>' }))
      assert.deepEqual(await flagsIn(s, 'Food'), [['$label.food', '$label.team']])
    })

    it('fileinto :flags labels that copy only', async () => {
      const s = setup()
      await s.activate(
        `require ["fileinto", "mailbox", "imap4flags", "copy"]; fileinto :copy :flags "$label.a" :create "A"; fileinto :create "B";`,
      )
      await s.deliver(mail())
      assert.deepEqual(await flagsIn(s, 'A'), [['$label.a']])
      assert.deepEqual(await flagsIn(s, 'B'), [[]])
    })

    it('drops a flag that is no IMAP keyword, and keeps the label next to it', async () => {
      const s = setup()
      await s.activate(`require ["imap4flags"]; addflag ["$label.x", "bad(flag"];`)
      await s.deliver(mail())
      assert.deepEqual(await flagsIn(s, 'INBOX'), [['$label.x']])
    })
  })

  it('discards and rejects', async () => {
    const s = setup()
    await s.activate('if header :contains "subject" "spam" { discard; }')
    assert.equal((await s.deliver(mail({ Subject: 'spam spam' }))).outcome, 'discarded')
    await s.activate('require "reject"; reject "Not here.";')
    const o = await s.deliver(mail())
    assert.equal(o.outcome, 'rejected')
    assert.equal(o.outcome === 'rejected' && o.reply.lines.join(' '), 'Not here.')
  })

  it('runtime errors fall back to the implicit keep', async () => {
    const s = setup()
    await s.activate('require ["ihave", "fileinto"]; fileinto "x"; error "broken";')
    assert.equal((await s.deliver(mail())).outcome, 'stored')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
    assert.ok(s.lines.some((l) => l.includes('broken')))
  })

  it('redirects through the outbound queue with an SRS sender and stops a loop', async () => {
    const s = setup()
    await s.activate('redirect "alice@elsewhere.example";')
    const o = await s.deliver(mail())
    assert.equal(o.outcome, 'forwarded')
    const [q] = await s.queued()
    assert.ok(q)
    assert.match(q.item.mailFrom.address, /^SRS0=.{4}=..=remote\.example=sender@example\.com$/)
    assert.equal(srsReverse(q.item.mailFrom.address, { ...SRS, now: s.now }), 'sender@remote.example')
    assert.deepEqual(
      q.item.rcpts.map((r) => r.address.address),
      ['alice@elsewhere.example'],
    )
    assert.equal(q.item.destination.class, 'remote')
    assert.match(q.text, /^X-Haraka-Sieve-Redirect: alice\r\nFrom: Sender/)
    // the redirected copy comes back: the account does not redirect it again
    const again = await s.deliver(q.text)
    assert.equal(again.outcome, 'stored')
    assert.equal((await s.queued()).length, 1)
  })

  it('seals what it forwards: the ARC set on top, over the message as it goes out (mark included)', async () => {
    const seen: { sender: string; text: string }[] = []
    const seal: ForwardSeal = async ({ item, body }) => {
      seen.push({ sender: item.mailFrom.address, text: await new Response(body).text() })
      return 'ARC-Seal: i=1; d=example.com\r\nARC-Authentication-Results: i=1; mx\r\n'
    }
    const s = setup({}, seal, { 'team@example.com': ['bob@example.com', 'far@elsewhere.example'] })
    await s.activate('redirect "alice@elsewhere.example";')
    await s.deliver(mail())
    await s.deliver(mail({ Subject: 'list' }), 'team@example.com')
    const queued = await s.queued()
    assert.equal(queued.length, 2)
    for (const q of queued)
      assert.match(q.text, /^ARC-Seal: i=1; d=example\.com\r\nARC-Authentication-Results: i=1; mx\r\n/)
    assert.match((queued[0] as { text: string }).text, /mx\r\nX-Haraka-Sieve-Redirect: alice\r\nFrom: Sender/)
    assert.match((queued[1] as { text: string }).text, /mx\r\nFrom: Sender/)
    assert.deepEqual(
      seen.map((x) => [x.sender, x.text.startsWith('X-Haraka-Sieve-Redirect: alice\r\n')]),
      [
        ['sender@remote.example', true],
        ['sender@remote.example', false],
      ],
    )
  })

  it('seals a forward of a message past max_in_memory, spooled or re-opened, over the whole message', async () => {
    const big = mail({}, 'y'.repeat(78).concat('\r\n').repeat(1024))
    const seen: string[] = []
    const seal: ForwardSeal = async ({ body }) => {
      seen.push(await new Response(body).text())
      return 'ARC-Seal: i=1; d=example.com\r\n'
    }
    const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sieve-seal-'))
    try {
      for (const reopen of [false, true]) {
        seen.length = 0
        const s = setup({}, seal, { 'team@example.com': ['far@elsewhere.example'] }, { maxInMemory: 4096, spoolDir })
        await s.activate('redirect "alice@elsewhere.example";')
        const source = () => (reopen ? { open: async () => body(big) } : body(big))
        await s.deliverer.deliver({ ...makeItem(['alice@example.com']), size: big.length }, source())
        await s.deliverer.deliver({ ...makeItem(['team@example.com']), size: big.length }, source())
        const marked = `X-Haraka-Sieve-Redirect: alice\r\n${big}`
        assert.deepEqual(seen, [marked, big])
        assert.deepEqual(
          (await s.queued()).map((q) => q.text),
          [`ARC-Seal: i=1; d=example.com\r\n${marked}`, `ARC-Seal: i=1; d=example.com\r\n${big}`],
        )
      }
      assert.deepEqual(fs.readdirSync(spoolDir), [])
    } finally {
      fs.rmSync(spoolDir, { recursive: true, force: true })
    }
  })

  it('a sealer that returns null, or throws, leaves the forward as it was', async () => {
    const quiet = setup({}, async () => null)
    await quiet.activate('redirect "alice@elsewhere.example";')
    await quiet.deliver(mail())
    assert.match((await quiet.queued())[0]?.text as string, /^X-Haraka-Sieve-Redirect: alice\r\nFrom: Sender/)
    const broken = setup({}, async () => {
      throw new Error('sealer bug')
    })
    await broken.activate('redirect "alice@elsewhere.example";')
    assert.equal((await broken.deliver(mail())).outcome, 'forwarded')
    assert.match((await broken.queued())[0]?.text as string, /^X-Haraka-Sieve-Redirect: alice\r\nFrom: Sender/)
  })

  it('keeps a local sender unrewritten', async () => {
    const s = setup()
    await s.activate('require "copy"; redirect :copy "x@elsewhere.example";')
    await s.deliver(mail({ From: 'bob@example.com' }), 'alice@example.com', 'bob@example.com')
    const [q] = await s.queued()
    assert.equal(q?.item.mailFrom.address, 'bob@example.com')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1 })
  })

  it('sends one vacation response per sender and period', async () => {
    const s = setup()
    await s.activate('require "vacation"; vacation :days 2 :subject "Away" "I am away until Monday.";')
    assert.equal((await s.deliver(mail())).outcome, 'stored')
    let q = await s.queued()
    assert.equal(q.length, 1)
    const reply = q[0] as { item: QueueItem; text: string }
    assert.equal(reply.item.mailFrom.address, '')
    assert.deepEqual(
      reply.item.rcpts.map((r) => [r.address.address, r.params.NOTIFY]),
      [['sender@remote.example', 'NEVER']],
    )
    assert.match(reply.text, /^From: alice@example\.com\r\nTo: <sender@remote\.example>\r\nSubject: Away\r\n/)
    assert.match(reply.text, /\r\nIn-Reply-To: <m1@remote\.example>\r\nReferences: <m1@remote\.example>\r\n/)
    assert.match(reply.text, /\r\nAuto-Submitted: auto-replied \(vacation\)\r\n/)
    assert.match(reply.text, /\r\n\r\nI am away until Monday\.$/)
    await s.deliver(mail({ 'Message-ID': '<m2@remote.example>' }))
    assert.equal((await s.queued()).length, 1, 'a second message in the period gets no response')
    s.tick(2 * 86_400_000 + 1)
    await s.deliver(mail({ 'Message-ID': '<m3@remote.example>' }))
    q = await s.queued()
    assert.equal(q.length, 2, 'after the period the sender gets a response again')
  })

  it('does not answer lists, automated mail, or mail not addressed to the user', async () => {
    const s = setup()
    await s.activate('require "vacation"; vacation "Away.";')
    await s.deliver(mail({ 'List-Id': '<list.example>' }))
    await s.deliver(mail({ 'Auto-Submitted': 'auto-generated' }))
    await s.deliver(mail({ Precedence: 'bulk' }))
    await s.deliver(mail({ To: 'someone@else.example' }))
    await s.deliver(mail(), 'alice@example.com', 'MAILER-DAEMON@remote.example')
    await s.deliver(mail(), 'alice@example.com', '')
    assert.equal((await s.queued()).length, 0)
    // an address the directory knows counts as the user's
    await s.deliver(mail({ To: 'a.smith@example.com' }))
    assert.equal((await s.queued()).length, 1)
  })

  it('applies an enabled JMAP VacationResponse without a script', async () => {
    const s = setup()
    await s.store.ensureAccount('alice' as AccountId)
    const account = await s.store.open('alice' as AccountId)
    const value = {
      id: 'singleton',
      isEnabled: true,
      subject: 'OOO',
      textBody: 'Out.',
      htmlBody: '<p>Out.</p>',
      updatedAt: 3,
    }
    await account.setMetadata(null, [
      { name: JMAP_VACATION_ENTRY, value: new TextEncoder().encode(JSON.stringify(value)) },
    ])
    await account.close()
    await s.deliver(mail())
    const [q] = await s.queued()
    assert.ok(q)
    assert.match(q.text, /Subject: OOO\r\n/)
    assert.match(q.text, /Content-Type: multipart\/alternative/)
    assert.ok(q.text.includes(Buffer.from('<p>Out.</p>').toString('base64')))
  })

  it('tracks duplicates only after a successful run', async () => {
    const s = setup()
    await s.activate('require ["duplicate", "fileinto", "mailbox"]; if duplicate { fileinto :create "Dupes"; }')
    await s.deliver(mail())
    await s.deliver(mail())
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1, Dupes: 1 })
  })

  it('includes personal scripts', async () => {
    const s = setup()
    await s.scripts.put(
      'alice' as AccountId,
      'lists',
      'require ["fileinto", "mailbox", "include"]; if exists "list-id" { fileinto :create "Lists"; return; }',
    )
    await s.activate('require ["include", "fileinto"]; include :personal "lists"; include :optional "nope";')
    const o = await s.deliver(mail({ 'List-Id': '<l.example>' }))
    assert.equal(o.outcome === 'stored' && o.mailbox.name, 'Lists')
    assert.deepEqual(await counts(s.store, 'alice'), { Lists: 1 })
  })

  it('sends a mailto notification', async () => {
    const s = setup()
    await s.activate(
      'require ["enotify"]; notify :importance "1" :message "New mail from boss" "mailto:alice@phone.example?body=Check%20it";',
    )
    await s.deliver(mail())
    const [q] = await s.queued()
    assert.ok(q)
    assert.equal(q.item.mailFrom.address, 'alice@example.com')
    assert.match(q.text, /Subject: New mail from boss\r\n/)
    assert.match(q.text, /Auto-Submitted: auto-notified\r\n/)
    assert.match(q.text, /\r\n\r\nCheck it$/)
  })

  it('without a send seam drops responses with a warning', async () => {
    const s = setup({ send: undefined })
    await s.activate('require "vacation"; vacation "Away.";')
    assert.equal((await s.deliver(mail())).outcome, 'stored')
    assert.ok(s.lines.some((l) => l.includes('no outbound transport')))
  })

  it('stores the copy with the header editheader left', async () => {
    const s = setup()
    await s.activate('require "editheader"; addheader "X-Filtered" "by sieve"; deleteheader "message-id";')
    await s.deliver(mail())
    assert.equal(
      await stored(s.store, 'alice', 'INBOX'),
      `X-Filtered: by sieve\r\n${mail().replace('Message-ID: <m1@remote.example>\r\n', '')}`,
    )
  })

  it('stored copy is the original message', async () => {
    const s = setup()
    await s.activate('keep;')
    await s.deliver(mail())
    assert.equal(await stored(s.store, 'alice', 'INBOX'), mail())
    assert.equal(typeof ('Q' as QueueId), 'string')
  })
})

describe('the same Sieve results for a message held in memory and one streamed past max_in_memory', () => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sieve-stream-'))
  after(() => fs.rmSync(spoolDir, { recursive: true, force: true }))

  const lines = (n: number, text: (i: number) => string) => Array.from({ length: n }, (_, i) => text(i)).join('')
  const attachment = Buffer.alloc(48 * 1024, 'attachment bytes ')
    .toString('base64')
    .replace(/.{76}/g, '$&\r\n')
  // every value a body test reads is larger than the streamed runs' window, except the first text and the HTML part
  const large = Buffer.concat([
    Buffer.from(
      mail(
        {
          Subject: 'Quarterly report',
          Date: 'Tue, 01 Dec 2026 10:00:00 +0000',
          'Content-Type': 'multipart/mixed; boundary="b1"',
          'MIME-Version': '1.0',
        },
        [
          `This is the prologue.\r\n${lines(80, (i) => `prologue filler ${i}\r\n`)}`,
          '--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nThe needle is =\r\nhere.\r\n',
          '--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>html</b> world</p>\r\n',
          `--b1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${lines(600, (i) => `line ${i} caf=C3=A9 and a soft =\r\nbreak=20\r\n`)}The far needle =\r\nis here.\r\n`,
          '--b1\r\nContent-Type: text/plain\r\nContent-Disposition: inline; filename="legacy.txt"\r\n\r\n',
        ].join(''),
      ),
    ),
    // no charset and not UTF-8: read as ISO-8859-1 (RFC 5173 §5 fallback)
    Buffer.from(`${lines(400, (i) => `legacy line ${i}\r\n`)}the fianc\u00e9e\r\n`, 'latin1'),
    Buffer.from(
      `--b1\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="report.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${attachment}\r\n--b1--\r\n${lines(80, (i) => `epilogue filler ${i}\r\n`)}This is the epilogue.\r\n`,
    ),
  ])
  const extensions = `require ["fileinto", "mailbox", "body", "copy", "imap4flags", "editheader", "relational",
  "comparator-i;ascii-numeric", "variables", "envelope", "subaddress", "spamtest", "spamtestplus", "virustest",
  "ihave", "date", "index", "regex", "mime", "foreverypart", "extracttext", "environment", "include"];`
  const tests = `${extensions}
addheader "X-Filtered" "yes";
deleteheader "message-id";
if ihave "vacation" { addheader "X-Ihave" "vacation"; }
if envelope :domain :is "from" "remote.example" { addflag "\\\\Seen"; }
if envelope :localpart :is "to" "alice" { addheader "X-Local" "alice"; }
if spamtest :percent :value "ge" :comparator "i;ascii-numeric" "50" { addheader "X-Spam" "likely"; }
if virustest :value "eq" :comparator "i;ascii-numeric" "1" { addheader "X-Virus" "clean"; }
if date :value "ge" "date" "year" "2026" { addheader "X-Year" "2026"; }
if environment :is "location" "MDA" { addheader "X-Where" "MDA"; }
if address :index 1 :domain "from" "remote.example" { redirect :copy "boss@elsewhere.example"; }
if body :text :contains "needle is here" { addflag "\\\\Flagged"; fileinto :create "Found"; }
if body :text :contains "far needle is here" { fileinto :create "Far"; }
if body :text :contains "caf\u00e9 and a soft break" { fileinto :create "Cafe"; }
if body :text :contains "the fianc\u00e9e" { fileinto :create "Legacy"; }
if body :text :matches "*needle*" { set "found" "\${1}"; addheader "X-Matched" "\${found}"; }
if body :text :count "eq" :comparator "i;ascii-numeric" "4" { addheader "X-Text-Parts" "4"; }
if allof (body :text :contains "html", not body :text :contains "<b>") { addheader "X-Html" "yes"; }
if body :content "application/octet-stream" :contains "attachment bytes attachment" { fileinto :create "Attached"; }
if body :content "multipart" :contains "the epilogue" { addheader "X-Epilogue" "yes"; }
if body :content "multipart" :contains "the prologue" { addheader "X-Prologue" "yes"; }
if body :raw :contains "--b1--" { keep; }
if body :raw :regex "needle is =\\\\s+here" { addheader "X-Regex" "raw"; }
if size :over 40K { fileinto :create "Big"; }
if header :mime :anychild :param "filename" "Content-Disposition" "report.bin" { addheader "X-Report" "yes"; }
if exists :mime :anychild "Content-Transfer-Encoding" { addheader "X-Encoded" "yes"; }
foreverypart {
  if header :mime :type "Content-Type" "text" {
    extracttext :first 24 "t";
    addheader :last "X-Extract" "\${t}";
  }
}`
  const edits = `${extensions}
require ["replace", "enclose"];
foreverypart { if header :mime :subtype "Content-Type" "octet-stream" { replace "Attachment removed."; } }
enclose :subject "Wrapped" :headers ["Message-ID: <wrapped@example.com>"] "This message was wrapped.";`

  /** Everything the delivery produced: outcomes, each mailbox's bytes and flags, the redirected copies. */
  async function run(
    script: string,
    deliverOpts: Partial<Parameters<typeof createDeliverService>[0]>,
    reopen: boolean,
    runnerOpts: Partial<Parameters<typeof createSieveRunner>[0]> = {},
  ) {
    const s = setup({ spam: () => 90, virus: () => 1, ...runnerOpts }, undefined, {}, deliverOpts)
    await s.activate(script)
    const source = reopen ? { open: async () => bodyOf(large) } : bodyOf(large)
    const outcomes = await s.deliverer.deliver(
      { ...makeItem(['alice@example.com'], { from: 'sender@remote.example' }), size: large.length },
      source,
    )
    const boxes = await counts(s.store, 'alice')
    const mailboxes: Record<string, string> = {}
    for (const name of Object.keys(boxes)) mailboxes[name] = await stored(s.store, 'alice', name)
    const flags: Record<string, unknown> = {}
    const account = await s.store.open('alice' as AccountId)
    for (const mb of await account.mailboxes())
      for await (const page of account.fetchMeta(mb.id, uidRange(1, 100), ['flags'], {}))
        flags[mb.name] = page.map((m) => m.flags)
    await account.close()
    const queued = (await s.queued()).map((q) => ({ to: q.item.rcpts.map((r) => r.address.address), text: q.text }))
    // a mailbox created by fileinto takes its UIDVALIDITY from the clock: compare the rest
    const sameAcrossRuns = JSON.parse(JSON.stringify(outcomes, (k, v) => (k === 'uidValidity' ? undefined : v)))
    return { outcomes: sameAcrossRuns, boxes, mailboxes, flags, queued }
  }

  /** The runner reads the message through its stream and searches values in windows of a few KiB. */
  const streamed = { maxInMemory: 4096, limits: { maxBodyValue: 4096 } }

  it('every extension that reads the message sees the same message below and above the thresholds', async () => {
    const memory = await run(tests, { maxInMemory: 1 << 20 }, false)
    assert.deepEqual(memory.boxes, { Found: 1, Far: 1, Cafe: 1, Legacy: 1, Attached: 1, Big: 1, INBOX: 1 })
    assert.equal(memory.queued.length, 1)
    assert.deepEqual(memory.flags.Found, [['\\Seen', '\\Flagged']])
    const head = (memory.mailboxes.INBOX ?? '').split('\r\n\r\n')[0] as string
    for (const h of [
      'X-Filtered: yes',
      'X-Ihave: vacation',
      'X-Local: alice',
      'X-Spam: likely',
      'X-Virus: clean',
      'X-Year: 2026',
      'X-Where: MDA',
      'X-Matched: The',
      'X-Text-Parts: 4',
      'X-Html: yes',
      'X-Epilogue: yes',
      'X-Prologue: yes',
      'X-Regex: raw',
      'X-Report: yes',
      'X-Encoded: yes',
      'X-Extract: The needle is here.',
      'X-Extract: <p>Hello <b>html</b> wor',
      'X-Extract: legacy line 0 legacy li',
    ])
      assert.ok(head.includes(h), `${h} in\n${head}`)
    assert.ok(!head.includes('Message-ID'))
    for (const [label, opts, reopen] of [
      ['spooled', { maxInMemory: 4096, spoolDir }, false],
      ['re-opened from its source', { maxInMemory: 4096, spoolDir }, true],
      ['held in memory, read through its stream', { maxInMemory: 1 << 20 }, false],
    ] as const)
      assert.deepEqual(await run(tests, opts, reopen, streamed), memory, label)
    assert.deepEqual(fs.readdirSync(spoolDir), [])
  })

  it('replace and enclose produce the same message below and above the thresholds', async () => {
    const memory = await run(edits, { maxInMemory: 1 << 20 }, false)
    const inbox = memory.mailboxes.INBOX ?? ''
    assert.match(inbox, /^Subject: Wrapped\r\nMessage-ID: <wrapped@example.com>\r\n/m)
    assert.ok(inbox.includes('Attachment removed.'))
    assert.ok(!inbox.includes(attachment.slice(0, 76)))
    assert.ok(inbox.includes('This is the epilogue.'))
    assert.deepEqual(await run(edits, { maxInMemory: 4096, spoolDir }, false, streamed), memory, 'spooled')
    assert.deepEqual(await run(edits, { maxInMemory: 4096, spoolDir }, true, streamed), memory, 're-opened')
  })
})

describe('Sieve on a 64 MB message', () => {
  v8.setFlagsFromString('--expose-gc')
  const gc = vm.runInNewContext('gc') as () => void
  /** Heap and external (Buffer) bytes in use, after a collection. */
  const used = () => {
    for (let i = 0; i < 3; i++) gc()
    const m = process.memoryUsage()
    return m.heapUsed + m.external
  }
  const MIB = 1 << 20

  it('runs header, body and editheader tests and stores the edited message within a bounded heap', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sieve-64m-'))
    try {
      const file = path.join(dir, 'big.eml')
      const fd = fs.openSync(file, 'w')
      const line = Buffer.from(`${'QUJD'.repeat(19)}\r\n`)
      const block = Buffer.concat(Array.from({ length: MIB / line.length }, () => line))
      try {
        fs.writeSync(
          fd,
          mail(
            { 'Content-Type': 'multipart/mixed; boundary="b1"', 'MIME-Version': '1.0' },
            '--b1\r\nContent-Type: text/plain\r\n\r\nSee the attachment.\r\n--b1\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n',
          ),
        )
        for (let n = 0; n < 64 * MIB; n += block.length) fs.writeSync(fd, block)
        fs.writeSync(fd, 'bGFzdCB3b3Jkcw==\r\n--b1--\r\n')
      } finally {
        fs.closeSync(fd)
      }
      const size = fs.statSync(file).size
      // measured while the script runs (`include :global`) and while the edited copy is committed
      const live: number[] = []
      let head = ''
      let storedBytes = 0
      const blobs = createMemoryBlobStore()
      const store = memoryStore({
        blobs: {
          ...blobs,
          writer() {
            const w = blobs.writer()
            let first = ''
            return {
              async write(chunk) {
                if (first.length < 64) first += Buffer.from(chunk.subarray(0, 64)).toString('latin1')
                storedBytes += chunk.byteLength
              },
              async commit() {
                live.push(used())
                head ||= first.slice(0, 64)
                return w.commit()
              },
              abort: () => w.abort(),
            }
          },
        },
      })
      const s = setup(
        {
          globalScript: async () => {
            live.push(used())
            return 'keep;'
          },
        },
        undefined,
        {},
        { maxInMemory: MIB, spoolDir: dir },
        store,
      )
      await s.activate(`require ["body", "editheader", "fileinto", "mailbox", "include"];
addheader "X-Big" "yes";
if header :contains "subject" "lunch" { addheader "X-Lunch" "yes"; }
if size :over 60M { addheader "X-Size" "over 60M"; }
if body :raw :contains "bGFzdCB3b3Jkcw==" { addheader "X-Raw" "end"; }
if body :content "application/octet-stream" :contains "last words" { addheader "X-Decoded" "end"; }
include :global "probe";`)
      const before = used()
      const outcomes = await s.deliverer.deliver(
        { ...makeItem(['alice@example.com']), size },
        { open: async () => Readable.toWeb(fs.createReadStream(file)) as ReadableStream<Uint8Array> },
      )
      assert.equal(outcomes.get('alice@example.com')?.outcome, 'stored')
      const added = 'X-Decoded: end\r\nX-Raw: end\r\nX-Size: over 60M\r\nX-Lunch: yes\r\nX-Big: yes\r\n'
      assert.equal(head, added.slice(0, 64))
      assert.equal(storedBytes, size + added.length)
      const peak = Math.max(...live) - before
      t.diagnostic(`${(peak / MIB).toFixed(1)} MiB more in use while the script ran and the edited copy was stored`)
      assert.ok(peak < 16 * MIB, `a ${(size / MIB).toFixed(0)} MiB message used ${(peak / MIB).toFixed(1)} MiB more`)
      await s.runner.close()
      await store.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('backscatter: unverified envelope senders', () => {
  const UNVERIFIED = { sender_auth: { verified: false, by: null, spf: 'softfail' } }

  it('no vacation response goes to an unverified sender, and none is tracked', async () => {
    const s = setup()
    await s.activate('require "vacation"; vacation "Away.";')
    assert.equal((await s.deliver(mail(), undefined, undefined, UNVERIFIED)).outcome, 'stored')
    assert.deepEqual(await s.queued(), [])
    assert.ok(s.lines.some((l) => l.includes('vacation: no response to sender@remote.example (sender not verified)')))
    // the same sender, verified later, still gets the response: the suppressed one was not tracked
    await s.deliver(mail({ 'Message-ID': '<m2@remote.example>' }))
    assert.equal((await s.queued()).length, 1)
  })

  it('a redirect of mail from an unverified sender gets an SRS address bounces to it are refused for', async () => {
    const s = setup()
    await s.activate('redirect "alice@elsewhere.example";')
    assert.equal((await s.deliver(mail(), undefined, undefined, UNVERIFIED)).outcome, 'forwarded')
    const [q] = await s.queued()
    const sender = q?.item.mailFrom.address ?? ''
    assert.match(sender, /^SRS0=.{4}=..=remote\.example=sender@example\.com$/)
    assert.deepEqual(srsLookup(sender, { ...SRS, now: s.now }), { address: 'sender@remote.example', verified: false })
    assert.deepEqual(q?.item.notes.sender_auth, UNVERIFIED.sender_auth)
  })
})
