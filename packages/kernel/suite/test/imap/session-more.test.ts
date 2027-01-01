import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import type { DirectoryBackend } from '#auth'
import type { MimePart } from '@haraka/message-index'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { decodePart, decodeQp, filterHeader, resolveSection, UnknownCte } from '../../src/imap/session/fetch.ts'
import { formatSet, sortedUidSet } from '../../src/imap/session/view.ts'
import { startImap, type TestServer } from './support/fixtures.ts'

const enc = (s: string) => Buffer.from(s, 'latin1')
const dec = (b: Uint8Array) => Buffer.from(b).toString('latin1')
const last = (lines: string[]) => lines.at(-1) as string

describe('fetch helpers', () => {
  it('decodes quoted-printable with soft breaks and trailing whitespace (RFC 2045 §6.7)', () => {
    assert.equal(dec(decodeQp(enc('hello  \r\nfoo=\r\nbar =3D x=\r\n=4\nend'))), 'hello\r\nfoobar = x=4\r\nend')
    assert.equal(dec(decodePart(enc('aGk='), 'BASE64')), 'hi')
    assert.equal(dec(decodePart(enc('x'), '8bit')), 'x')
    assert.throws(() => decodePart(enc('x'), 'x-uuencode'), UnknownCte)
  })

  it('filters header fields, keeping folded lines and bare-LF ends', () => {
    const h = enc('Subject: a\r\n b\r\nFrom: x\nNoColon\r\nTo: y\r\n\r\n')
    assert.equal(dec(filterHeader(h, ['subject', 'to'], false)), 'Subject: a\r\n b\r\nTo: y\r\n\r\n')
    assert.equal(dec(filterHeader(h, ['subject'], true)), 'From: x\nTo: y\r\n\r\n')
  })

  it('resolves sections in the MIME tree', () => {
    const part = (section: string, extra: Partial<MimePart> = {}): MimePart =>
      ({
        section,
        header: { start: 0, end: 1 },
        body: { start: 1, end: 2 },
        children: [],
        message: null,
        transferEncoding: '7bit',
        ...extra,
      }) as MimePart
    const inner = part('', { header: { start: 10, end: 11 }, body: { start: 11, end: 12 } })
    const root = part('', { children: [part('1'), part('2', { message: inner })] })
    assert.equal(resolveSection(root, { part: [] })?.end, 2)
    assert.equal(resolveSection(root, { part: [], text: 'MIME' }), null)
    assert.equal(resolveSection(root, { part: [2], text: 'HEADER' })?.start, 10)
    assert.equal(resolveSection(root, { part: [2], text: 'TEXT' })?.start, 11)
    assert.equal(resolveSection(root, { part: [1], text: 'TEXT' }), null)
    assert.equal(resolveSection(root, { part: [1], text: 'HEADER.FIELDS', fields: ['a'] }), null)
    assert.equal(resolveSection(root, { part: [1], text: 'MIME' })?.start, 0)
    assert.equal(resolveSection(root, { part: [2, 1] })?.start, 11)
    assert.equal(resolveSection(root, { part: [3] }), null)
  })

  it('formats sets', () => {
    assert.equal(formatSet([1, 2, 3, 5, 7, 8]), '1:3,5,7:8')
    assert.equal(formatSet([]), '')
    assert.deepEqual(sortedUidSet([1, 2, 2, 4]), {
      ranges: [
        [1, 2],
        [4, 4],
      ],
    })
  })
})

const directory = {
  principal: async (id: PrincipalId) => ({ id, quota: { storage: 10_240, messages: 100, mailboxes: null } }),
} as unknown as DirectoryBackend

describe('imap session: more', () => {
  let server: TestServer
  let c: RawImap
  before(async () => {
    server = await startImap({ directory, framer: { streamThreshold: 64 }, settings: { pageSize: 2 } })
    c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    for (let i = 1; i <= 3; i++) await c.run('APPEND INBOX', `Subject: ${i}\r\n\r\nx\r\n`)
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('sends a large FETCH in pages', async () => {
    await c.run('SELECT INBOX')
    const f = await c.run('FETCH 1:* (UID FLAGS)')
    assert.equal(f.filter((l) => / FETCH /.test(l)).length, 3)
    assert.match(last(f), /OK Fetch completed/)
  })

  it('a PARTIAL range past the start selects nothing in SORT, as in SEARCH (RFC 9394)', async () => {
    const search = await c.run('SEARCH RETURN (PARTIAL -10:-5) ALL')
    assert.match(search[0] as string, /PARTIAL \(-10:-5 NIL\)/)
    const sort = await c.run('SORT RETURN (PARTIAL -10:-5) (ARRIVAL) UTF-8 ALL')
    assert.match(sort[0] as string, /PARTIAL \(-10:-5 NIL\)/)
  })

  it('reports quota limits from the directory', async () => {
    const q = await c.run('GETQUOTA ""')
    assert.match(q[0] as string, /^\* QUOTA "" \(STORAGE \d+ 10 MESSAGE 3 100\)$/)
  })

  it('refuses streamed literals outside APPEND and before login', async () => {
    const big = 'x'.repeat(100)
    assert.match(last(await c.run('SEARCH SUBJECT', big)), /NO \[LIMIT\]|BAD/)
    const d = new RawImap(server.port)
    await d.greeting
    assert.match(last(await d.run('LOGIN', big)), /NO \[LIMIT\]|BAD/)
    d.close()
  })

  it('CATENATE with a streamed TEXT part', async () => {
    const text = `Subject: cat\r\n\r\n${'y'.repeat(200)}\r\n`
    const r = await c.pipeline([{ command: `APPEND INBOX CATENATE (TEXT {${text.length}+}\r\n${text})` }])
    assert.match(last(r), /OK \[APPENDUID/)
  })

  it('ENABLE CONDSTORE while selected reports HIGHESTMODSEQ; QRESYNC with known UIDs; MIN MODSEQ', async () => {
    const d = new RawImap(server.port)
    await d.greeting
    await d.run('LOGIN alice pw')
    const sel = await d.run('SELECT INBOX')
    const uv = /UIDVALIDITY (\d+)/.exec(sel.join('\n'))?.[1]
    const en = await d.run('ENABLE CONDSTORE QRESYNC')
    assert.match(en[1] as string, /^\* OK \[HIGHESTMODSEQ \d+\]/)
    const q = await d.run(`SELECT INBOX (QRESYNC (${uv} 1 1:*))`)
    assert.ok(
      q.some((l) => /FETCH \(UID 1 FLAGS/.test(l)),
      q.join('\n'),
    )
    const m = await d.run('SEARCH RETURN (MIN) MODSEQ 1')
    assert.match(m[0] as string, /MIN 1 MODSEQ \d+/)
    const none = await d.run('SEARCH RETURN (MAX) UID 999 MODSEQ 1')
    assert.match(none[0] as string, /^\* ESEARCH \(TAG "T\d+"\)$/)
    assert.match(last(await d.run(`SELECT INBOX (QRESYNC (${uv} 1))`)), /OK/)
    d.close()
  })

  it('lists a Snoozed mailbox and refuses mail put into it (draft-ietf-extra-email-snooze)', async () => {
    assert.match(last(await c.run('CREATE Snoozed (USE (\\Snoozed))')), /OK/)
    assert.ok((await c.run('LIST "" * RETURN (SPECIAL-USE)')).some((l) => /\\Snoozed\) "\/" Snoozed/.test(l)))
    const mail = 'Subject: s\r\n\r\nx\r\n'
    assert.match(last(await c.run('APPEND Snoozed', mail)), /NO \[CANNOT\]/)
    await c.run('SELECT INBOX')
    assert.match(last(await c.run('COPY 1 Snoozed')), /NO \[CANNOT\]/)
    assert.match(last(await c.run('MOVE 1 Snoozed')), /NO \[CANNOT\]/)
    assert.match(last(await c.run('REPLACE 1 Snoozed', mail)), /NO \[CANNOT\]/)
    assert.match((await c.run('STATUS Snoozed (MESSAGES)'))[0] as string, /MESSAGES 0/)
  })

  it('follows a rename of the selected mailbox by another session', async () => {
    await c.run('CREATE Ren')
    await c.run('APPEND Ren', 'Subject: r\r\n\r\nx\r\n')
    const d = new RawImap(server.port)
    await d.greeting
    await d.run('LOGIN alice pw')
    await d.run('SELECT Ren')
    await c.run('RENAME Ren Ren2')
    assert.match(last(await d.run('NOOP')), /OK/)
    assert.match((await d.run('FETCH 1 UID'))[0] as string, /UID 1/)
    d.close()
  })

  it('answers STATUS RECENT before and after a session saw the messages', async () => {
    await c.run('CREATE Rec')
    await c.run('APPEND Rec', 'Subject: r\r\n\r\nx\r\n')
    assert.match((await c.run('STATUS Rec (RECENT)'))[0] as string, /RECENT 1/)
    await c.run('EXAMINE Rec')
    assert.match((await c.run('STATUS Rec (RECENT)'))[0] as string, /RECENT 1/)
    await c.run('SELECT Rec')
    assert.match((await c.run('STATUS Rec (RECENT)'))[0] as string, /RECENT 0/)
    const store = await server.store.open('alice' as AccountId)
    await store.close()
  })
})
