import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { fetchUrlauth, generateUrlauth, parseUrlauth } from '../../src/imap/index.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const last = (lines: string[]) => lines.at(-1) as string
const msg = (n: number | string, body = `body ${n}`) => `From: s${n}@example.com\r\nSubject: m${n}\r\n\r\n${body}\r\n`

async function login(server: TestServer, user = 'alice'): Promise<RawImap> {
  const c = new RawImap(server.port)
  await c.greeting
  await c.run(`LOGIN ${user} pw`)
  return c
}

async function pushed(c: RawImap, ms = 300): Promise<string[]> {
  const out: string[] = []
  for (let l = await c.waitLine(ms); l !== null; l = await c.waitLine(ms)) out.push(l)
  return out
}

describe('Later tier', () => {
  let server: TestServer
  let a: RawImap
  before(async () => {
    server = await startImap({ settings: { urlauth: true } })
    a = await login(server)
    await a.run('CREATE Work')
    await a.run('CREATE Work/Deep')
    await a.run('SUBSCRIBE Work')
    await a.run('APPEND INBOX', msg(1, 'needle here'))
    await a.run('APPEND Work', msg(2, 'needle there'))
    await a.run('APPEND Work/Deep', msg(3, 'needle deep'))
    await a.run('APPEND Work/Deep', msg(4, 'nothing'))
  })
  after(async () => {
    a.close()
    await server.close()
  })

  it('MULTISEARCH searches several mailboxes, by UID, one ESEARCH each (RFC 7377)', async () => {
    const r = await a.run('ESEARCH IN (personal) BODY needle')
    assert.deepEqual(
      r
        .filter((l) => l.startsWith('* ESEARCH'))
        .map((l) => l.replace(/UIDVALIDITY \d+/, 'UIDVALIDITY n').replace(/TAG "T\d+"/, 'TAG "t"')),
      [
        '* ESEARCH (TAG "t" MAILBOX INBOX UIDVALIDITY n) UID ALL 1',
        '* ESEARCH (TAG "t" MAILBOX Work UIDVALIDITY n) UID ALL 1',
        '* ESEARCH (TAG "t" MAILBOX Work/Deep UIDVALIDITY n) UID ALL 1',
      ],
    )
    const sub = await a.run('ESEARCH IN (subtree-one Work) RETURN (COUNT) ALL')
    assert.equal(sub.filter((l) => l.includes('COUNT')).length, 2)
    const one = await a.run('ESEARCH IN (mailboxes Work/Deep subscribed inboxes) RETURN (MIN MAX) UID 1:* MODSEQ 1')
    assert.equal(one.filter((l) => l.startsWith('* ESEARCH')).length, 3)
    assert.match(last(await a.run('ESEARCH IN (personal) 1:2')), /BAD Sequence numbers/)
    assert.match(last(await a.run('ESEARCH IN (personal) RETURN (SAVE) ALL')), /BAD SAVE needs/)
    assert.match(last(await a.run('ESEARCH IN (personal) RETURN (UPDATE) ALL')), /BAD UPDATE/)
    assert.match(last(await a.run('ESEARCH CHARSET KOI8-R ALL')), /NO \[BADCHARSET/)
    await a.run('SELECT Work')
    const sel = await a.run('ESEARCH RETURN (SAVE ALL) BODY needle')
    assert.match(sel[0] as string, /MAILBOX Work .* UID ALL 1$/)
    assert.equal(
      (await a.run('ESEARCH IN (selected) NEW'))[0],
      `* ESEARCH (TAG "T${Number(/T(\d+)/.exec(last(sel))?.[1]) + 1}" MAILBOX Work UIDVALIDITY ${/UIDVALIDITY (\d+)/.exec(sel[0] as string)?.[1]}) UID ALL 1`,
    )
    await a.run('UNSELECT')
  })

  it('URLAUTH: GENURLAUTH, URLFETCH by the owner and another user, RESETKEY revokes (RFC 4467)', async () => {
    const sel = await a.run('EXAMINE INBOX')
    assert.ok(sel.includes('* OK [URLMECH INTERNAL] URLAUTH'), sel.join('\n'))
    const rump = 'imap://alice@example.com/INBOX/;UID=1/;SECTION=TEXT;URLAUTH=authuser'
    const g = await a.run(
      `GENURLAUTH "${rump}" INTERNAL "imap://alice@example.com/INBOX/;UID=1;URLAUTH=user+alice" INTERNAL`,
    )
    const urls = [...(g[0] as string).matchAll(/"([^"]+)"/g)].map((m) => m[1] as string)
    assert.equal(urls.length, 2)
    assert.match(urls[0] as string, /:internal:01[0-9a-f]{32}$/)
    const f = await a.run(`URLFETCH "${urls[0]}" "${urls[1]}" "${urls[0]}x"`)
    assert.match(f[0] as string, /needle here/)
    assert.match(f[0] as string, /NIL$/)
    const b = await login(server, 'bob')
    const fb = await b.run(`URLFETCH "${urls[0]}" "${urls[1]}"`)
    assert.match(fb[0] as string, /\{13\}\r\nneedle here\r\n "imap/)
    assert.match(fb[0] as string, /NIL$/)
    assert.match(last(await a.run('GETMETADATA INBOX (/private/vendor/haraka/urlauth-key)')), /OK/)
    assert.equal((await a.run('GETMETADATA (DEPTH infinity) INBOX (/private)')).length, 1)
    assert.match(last(await a.run('RESETKEY INBOX')), /OK \[URLMECH INTERNAL\]/)
    assert.match((await b.run(`URLFETCH "${urls[0]}"`))[0] as string, /NIL$/)
    assert.match(last(await a.run('RESETKEY')), /OK All keys removed/)
    assert.match(last(await a.run('RESETKEY INBOX X-OTHER')), /BAD/)
    assert.match(last(await a.run(`GENURLAUTH "${rump}" X-OTHER`)), /BAD Unknown URLAUTH mechanism/)
    assert.match(
      last(await a.run('GENURLAUTH "imap://bob@example.com/INBOX/;UID=1;URLAUTH=authuser" INTERNAL')),
      /BAD The URL must name/,
    )
    assert.match(
      last(await a.run('GENURLAUTH "imap://alice@example.com/Nope/;UID=1;URLAUTH=authuser" INTERNAL')),
      /BAD No such mailbox/,
    )
    assert.match(last(await a.run('GENURLAUTH "nonsense" INTERNAL')), /BAD Invalid URLAUTH URL/)
    const many = Array.from({ length: 65 }, () => `"${urls[0]}"`).join(' ')
    assert.match(last(await a.run(`URLFETCH ${many}`)), /BAD At most 64 URLs per URLFETCH/)
    b.close()
    await a.run('UNSELECT')
  })

  it('URLAUTH validation as BURL uses it: submit+, expiry, sections and partials', async () => {
    const store = await server.store.open('alice' as never)
    const open = async () => server.store.open('alice' as never)
    const submit = await generateUrlauth(store, 'imap://alice@h/INBOX/;UID=1/;PARTIAL=0.6;URLAUTH=submit+alice')
    assert.ok(submit)
    const fetched = await fetchUrlauth(submit as string, { user: 'alice', submit: true }, open, Date.now())
    assert.equal(fetched?.size, 6)
    assert.equal(await new Response(fetched?.data).text(), 'From: ')
    assert.equal(await fetchUrlauth(submit as string, { user: 'alice', submit: false }, open, Date.now()), null)
    const expired = await generateUrlauth(
      store,
      'imap://alice@h/INBOX/;UID=1;EXPIRE=2000-01-01T00:00:00Z;URLAUTH=authuser',
    )
    assert.equal(await fetchUrlauth(expired as string, { user: 'bob', submit: false }, open, Date.now()), null)
    const bad = await generateUrlauth(store, 'imap://alice@h/INBOX/;UID=1/;SECTION=9;URLAUTH=authuser')
    assert.equal(await fetchUrlauth(bad as string, { user: 'bob', submit: false }, open, Date.now()), null)
    const gone = await generateUrlauth(store, 'imap://alice@h/INBOX/;UID=99;URLAUTH=authuser')
    assert.equal(await fetchUrlauth(gone as string, { user: 'bob', submit: false }, open, Date.now()), null)
    const uv = await generateUrlauth(store, 'imap://alice@h/INBOX;UIDVALIDITY=1/;UID=1;URLAUTH=authuser')
    assert.equal(await fetchUrlauth(uv as string, { user: 'bob', submit: false }, open, Date.now()), null)
    assert.equal(
      await fetchUrlauth(submit as string, { user: 'alice', submit: true }, async () => null, Date.now()),
      null,
    )
    assert.equal(await generateUrlauth(store, `${submit}`), null)
    assert.equal(parseUrlauth('imap://a@h/INBOX/;UID=1/;SECTION=x;URLAUTH=authuser'), null)
    assert.equal(parseUrlauth('imap://a@h/INBOX/;UID=1;EXPIRE=garbage;URLAUTH=authuser'), null)
    assert.equal(parseUrlauth('imap://a%ZZ@h/INBOX/;UID=1;URLAUTH=authuser'), null)
    assert.equal(parseUrlauth('imap://a@h/INBOX/;UID=1/;SECTION=MIME;URLAUTH=authuser'), null)
    assert.deepEqual(parseUrlauth('imap://a@h/INBOX/;UID=1/;SECTION=1.MIME;URLAUTH=anonymous')?.section, {
      part: [1],
      text: 'MIME',
    })
    await store.close()
  })

  it('NOTIFY sends STATUS, LIST and METADATA for other mailboxes, and selected updates at once (RFC 5465)', async () => {
    const n = await a.run(
      'NOTIFY SET STATUS (selected (MessageNew MessageExpunge FlagChange)) (personal (MessageNew MessageExpunge FlagChange MailboxName SubscriptionChange MailboxMetadataChange ServerMetadataChange))',
    )
    assert.ok(
      n.some((l) => /^\* STATUS Work \(MESSAGES 1 UIDNEXT 2 UIDVALIDITY \d+ HIGHESTMODSEQ \d+\)$/.test(l)),
      n.join('\n'),
    )
    const b = await login(server, 'alice')
    await b.run('APPEND Work', msg(5))
    await b.run('CREATE Fresh')
    await b.run('RENAME Fresh Fresher')
    await b.run('SUBSCRIBE Fresher')
    await b.run('SETMETADATA Fresher (/private/comment "x")')
    await b.run('SETMETADATA "" (/private/comment "y")')
    await b.run('DELETE Fresher')
    const got = await pushed(a)
    assert.ok(
      got.some((l) => /^\* STATUS Work \(MESSAGES 2 /.test(l)),
      got.join('\n'),
    )
    assert.ok(got.includes('* LIST () "/" Fresh'), got.join('\n'))
    assert.ok(got.includes('* LIST () "/" Fresher ("OLDNAME" (Fresh))'), got.join('\n'))
    assert.ok(got.includes('* LIST (\\Subscribed) "/" Fresher'), got.join('\n'))
    assert.ok(got.includes('* METADATA Fresher /private/comment'), got.join('\n'))
    assert.ok(got.includes('* METADATA "" /private/comment'), got.join('\n'))
    assert.ok(got.includes('* LIST (\\NonExistent) "/" Fresher'), got.join('\n'))
    await a.run('SELECT INBOX')
    await b.run('APPEND INBOX', msg(6))
    const sel = await pushed(a)
    assert.ok(sel.includes('* 2 EXISTS'), sel.join('\n'))
    await b.run('STORE 1 +FLAGS ($x)')
    const during = await a.run('NOOP')
    assert.ok(during.length >= 1)
    assert.match(last(await a.run('NOTIFY SET (selected (MailboxName))')), /BAD Only message events/)
    assert.match(last(await a.run('NOTIFY SET (personal (MessageNew))')), /NO \[BADEVENT\]/)
    assert.match(
      last(await a.run('NOTIFY SET (personal (MessageNew MessageExpunge AnnotationChange))')),
      /NO \[BADEVENT\]/,
    )
    assert.match(
      last(
        await a.run(
          'NOTIFY SET (inboxes NONE) (subtree Work (MessageNew MessageExpunge)) (subscribed (MessageNew MessageExpunge)) (mailboxes Work/Deep (FlagChange))',
        ),
      ),
      /OK/,
    )
    await b.run('APPEND Work/Deep', msg(7))
    await b.run('APPEND INBOX', msg(8))
    const sub = await pushed(a)
    assert.ok(
      sub.some((l) => l.startsWith('* STATUS Work/Deep (MESSAGES 3 ')),
      sub.join('\n'),
    )
    assert.match(last(await a.run('NOTIFY NONE')), /OK Notify off/)
    await b.run('APPEND Work', msg(9))
    assert.deepEqual(await pushed(a), [])
    b.close()
  })
})

describe('Later tier switched off', () => {
  it('answers BAD when NOTIFY and URLAUTH are disabled', async () => {
    const server = await startImap({ settings: { notify: false, urlauth: false, multisearch: false } })
    const c = await login(server)
    const caps = (await c.run('CAPABILITY'))[0] as string
    assert.doesNotMatch(caps, /NOTIFY|URLAUTH|MULTISEARCH/)
    assert.match(last(await c.run('NOTIFY NONE')), /BAD NOTIFY is not available/)
    assert.match(last(await c.run('RESETKEY')), /BAD URLAUTH is not available/)
    c.close()
    await server.close()
  })

  it('leaves URLAUTH off unless the settings turn it on', async () => {
    const server = await startImap()
    const c = await login(server)
    assert.doesNotMatch((await c.run('CAPABILITY'))[0] as string, /URLAUTH/)
    c.close()
    await server.close()
  })
})
