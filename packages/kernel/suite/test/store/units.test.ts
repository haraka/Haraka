import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId, Uid } from 'haraka/core'
import type { MessageIndex, MimePart, ThreadKeys } from '@haraka/message-index'
import {
  beaconMatches,
  bytesStream,
  type ChangeBeacon,
  createInProcessNotifier,
  createMemoryBlobStore,
  decodeStream,
  EMPTY_UID_SET,
  hasUid,
  intersectSorted,
  isEmptyUidSet,
  isPrivate,
  type MessageRow,
  matchesQuery,
  needsIndex,
  orderedSubject,
  pages,
  references,
  sectionRange,
  sortRows,
  StoreError,
  uidCount,
  uidRange,
  uidSet,
  uidsOf,
  unionUidSets,
} from '#store'
import { readAll } from '../../../../../conformance/store/kit.ts'

const code = (c: string) => (err: unknown) => err instanceof StoreError && err.code === c

describe('UidSet helpers', () => {
  it('builds canonical sets and answers membership without expanding ranges', () => {
    assert.deepEqual(uidSet([5, 1, 2, 3, 3, 9, 10]), {
      ranges: [
        [1, 3],
        [5, 5],
        [9, 10],
      ],
    })
    assert.deepEqual(uidRange(3, 1), EMPTY_UID_SET)
    assert.deepEqual([...uidsOf(uidSet([1, 2, 7]))], [1, 2, 7])
    const all = uidRange(1, 0xffff_ffff)
    assert.deepEqual(intersectSorted(all, Uint32Array.from([4, 8])), [4, 8])
    assert.equal(hasUid(uidSet([1, 5, 9]), 5), true)
    assert.equal(hasUid(uidSet([1, 5, 9]), 4), false)
    assert.equal(hasUid(uidSet([1, 5, 9]), 0), false)
    assert.equal(uidCount(uidSet([1, 2, 3, 7])), 4)
    assert.equal(isEmptyUidSet(EMPTY_UID_SET), true)
    assert.equal(isEmptyUidSet(all), false)
    assert.deepEqual(unionUidSets(uidSet([5, 6]), uidSet([1, 2]), uidSet([3, 9])), uidSet([1, 2, 3, 5, 6, 9]))
    assert.deepEqual(unionUidSets(uidRange(1, 9), uidSet([4])), uidRange(1, 9))
    assert.deepEqual(pages([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  })
})

describe('beacons and the in-process notifier', () => {
  const b = (mailbox: string | null): ChangeBeacon => ({
    account: 'a' as AccountId,
    mailbox: mailbox as MailboxId | null,
    modseq: 1n,
    types: ['append'],
  })
  it('matches mailbox sets; account-level beacons reach every set', () => {
    const m = 'm1' as MailboxId
    assert.equal(beaconMatches({ type: 'selected', mailbox: m }, b('m1')), true)
    assert.equal(beaconMatches({ type: 'selected', mailbox: m }, b('m2')), false)
    assert.equal(beaconMatches({ type: 'mailboxes', mailboxes: [m] }, b('m2')), false)
    assert.equal(beaconMatches({ type: 'subtree', mailboxes: [m] }, b('m1')), true)
    assert.equal(beaconMatches({ type: 'subscribed' }, b('m9')), true)
    assert.equal(beaconMatches({ type: 'selected', mailbox: m }, b(null)), true)
  })
  it('delivers to matching subscribers of the account until they leave', async () => {
    const n = createInProcessNotifier()
    const got: string[] = []
    const off = n.subscribe('a' as AccountId, { type: 'selected', mailbox: 'm1' as MailboxId }, (x) =>
      got.push(`1:${x.mailbox}`),
    )
    const ac = new AbortController()
    n.subscribe('a' as AccountId, { type: 'account' }, (x) => got.push(`2:${x.mailbox}`), ac.signal)
    const pre = new AbortController()
    pre.abort()
    n.subscribe('a' as AccountId, { type: 'account' }, () => got.push('never'), pre.signal)
    await n.publish(b('m1'))
    await n.publish(b('m2'))
    await n.publish({ ...b('m1'), account: 'other' as AccountId })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(got, ['1:m1', '2:m1', '2:m2'])
    off()
    ac.abort()
    await n.publish(b('m1'))
    await new Promise((r) => setImmediate(r))
    assert.equal(got.length, 3)
    n.subscribe('a' as AccountId, { type: 'account' }, () => got.push('closed'))
    await n.close()
    await n.publish(b('m1'))
    await new Promise((r) => setImmediate(r))
    assert.equal(got.length, 3)
  })
  it("a second unsubscribe of a gone subscriber leaves the account's later subscribers alone", async () => {
    const n = createInProcessNotifier()
    const got: string[] = []
    const off = n.subscribe('a' as AccountId, { type: 'account' }, () => got.push('first'))
    off()
    n.subscribe('a' as AccountId, { type: 'account' }, () => got.push('second'))
    off()
    await n.publish(b('m1'))
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(got, ['second'])
  })
})

describe('memory blob store', () => {
  it('covers the BlobStore surface', async () => {
    let now = 1000
    const s = createMemoryBlobStore({ now: () => now })
    const w = s.writer()
    await w.write(Buffer.from('hello'))
    const r = await w.commit()
    await assert.rejects(w.write(Buffer.from('x')), code('BLOB_IO'))
    const a = s.writer()
    await a.write(Buffer.from('gone'))
    await a.abort()
    await assert.rejects(a.commit(), code('BLOB_IO'))
    assert.equal(await s.size(r.id), 5)
    assert.equal(await s.size('nope' as never), null)
    assert.equal((await readAll(await s.get(r.id, { start: 1, end: 3 }))).toString(), 'el')
    assert.equal((await readAll(bytesStream(new Uint8Array(0)))).length, 0)
    await assert.rejects(s.get('nope' as never), code('BLOB_NOT_FOUND'))
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(s.get(r.id, undefined, ac.signal))
    const late = s.writer()
    await assert.rejects(late.commit(ac.signal))
    await assert.rejects(s.list(ac.signal)[Symbol.asyncIterator]().next())
    for (let i = 0; i < 600; i++) {
      const x = s.writer()
      await x.write(Buffer.from(`${i}`))
      await x.commit()
    }
    const listed: string[][] = []
    for await (const page of s.list()) listed.push([...page])
    assert.deepEqual(
      listed.map((p) => p.length),
      [500, 101],
    )
    await assert.rejects(s.sweep(() => false, { graceMs: 0 }, ac.signal))
    now += 10
    assert.equal((await s.sweep((id) => id !== r.id, { graceMs: 5 })).removed, 1)
    await s.delete(r.id)
    assert.equal(await s.has(r.id), false)
    await s.close()
  })
})

const chunked = (parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(Buffer.from(p, 'latin1'))
      c.close()
    },
  })

describe('transfer decoding', () => {
  const decode = async (enc: string, parts: string[]) =>
    (await readAll(decodeStream(enc, chunked(parts)))).toString('latin1')
  it('decodes base64 across chunk boundaries, skipping whitespace, stopping at padding', async () => {
    assert.equal(await decode('BASE64', ['aGVs', 'bG8g\r\nd29y', 'bGQ', '=', '=junk']), 'hello world')
    assert.equal(await decode('base64', ['!!!']), '')
  })
  it('decodes quoted-printable: =XX, soft breaks, a malformed = kept', async () => {
    assert.equal(
      await decode('quoted-printable', ['caf=C3=A9 =\r\nnext =', '\nline =4', '1 =zz end=']),
      'caf\xc3\xa9 next line A =zz end=',
    )
    assert.equal(await decode('quoted-printable', ['a=']), 'a=')
    assert.equal(await decode('quoted-printable', ['=e9=9=G1']), '\xe9=9=G1')
  })
  it('passes identity encodings through and refuses unknown ones', async () => {
    for (const enc of ['7bit', '8bit', 'binary']) assert.equal(await decode(enc, ['as is']), 'as is')
    assert.throws(() => decodeStream('x-uuencode', chunked([])), code('STORE_CANNOT'))
  })
})

function part(section: string, at: number, extra: Partial<MimePart> = {}): MimePart {
  return {
    section,
    header: { start: at, end: at + 10 },
    body: { start: at + 10, end: at + 20 },
    contentType: { type: 'text', subtype: 'plain', params: {} },
    transferEncoding: 'base64',
    disposition: null,
    id: null,
    description: null,
    language: null,
    location: null,
    md5: null,
    size: 10,
    lines: 1,
    children: [],
    message: null,
    problems: [],
    ...extra,
  }
}

describe('sectionRange', () => {
  const inner = part('2', 200, { children: [part('2.1', 220), part('2.2', 240)] })
  const rfc822 = part('2', 100, {
    message: { ...inner, section: '2' },
    contentType: { type: 'message', subtype: 'rfc822', params: {} },
  })
  const root = part('', 0, { children: [part('1', 30), rfc822] })
  const index = { size: 500, root } as unknown as MessageIndex
  it('maps IMAP sections to byte ranges', () => {
    assert.deepEqual(sectionRange(index, ''), { start: 0, end: 500 })
    assert.deepEqual(sectionRange(index, 'HEADER'), { start: 0, end: 10 })
    assert.deepEqual(sectionRange(index, 'text'), { start: 10, end: 20 })
    assert.deepEqual(sectionRange(index, '1'), { start: 40, end: 50, encoding: 'base64' })
    assert.deepEqual(sectionRange(index, '1.MIME'), { start: 30, end: 40 })
    assert.deepEqual(sectionRange(index, '2.HEADER'), { start: 200, end: 210 })
    assert.deepEqual(sectionRange(index, '2.TEXT'), { start: 210, end: 220 })
    assert.deepEqual(sectionRange(index, '2.2'), { start: 250, end: 260, encoding: 'base64' })
    const single = { size: 9, root: part('', 0) } as unknown as MessageIndex
    assert.deepEqual(sectionRange(single, '1'), { start: 10, end: 20, encoding: 'base64' })
  })
  it('refuses sections that do not exist or do not apply', () => {
    assert.throws(() => sectionRange(index, '3'), code('STORE_NO_MESSAGE'))
    assert.throws(() => sectionRange(index, 'BOGUS'), code('STORE_NO_MESSAGE'))
    assert.throws(() => sectionRange(index, 'MIME'), code('STORE_CANNOT'))
    assert.throws(() => sectionRange(index, '1.HEADER'), code('STORE_NO_MESSAGE'))
  })
})

const keys = (k: Partial<ThreadKeys> & { date: number }): ThreadKeys => ({
  messageId: null,
  inReplyTo: null,
  references: [],
  baseSubject: '',
  isReply: false,
  ...k,
})
const t = (uid: Uid, k: Partial<ThreadKeys> & { date: number }) => ({ uid, thread: keys(k) })
const shape = (tree: readonly { uid: Uid | null; children: readonly unknown[] }[]): unknown =>
  tree.map((n) => (n.children.length ? [n.uid, shape(n.children as never)] : n.uid))

describe('THREAD', () => {
  it('ORDEREDSUBJECT groups by base subject, ordered by date', () => {
    const tree = orderedSubject([
      t(1, { baseSubject: 'b', date: 3 }),
      t(2, { baseSubject: 'a', date: 1 }),
      t(3, { baseSubject: 'a', date: 2 }),
    ])
    assert.deepEqual(shape(tree), [[2, [3]], 1])
  })
  it('REFERENCES keeps dummies with several children at the root and promotes single ones', () => {
    const tree = references([
      t(1, { messageId: '<a>', references: ['<x>'], baseSubject: 's1', date: 1 }),
      t(2, { messageId: '<b>', references: ['<x>'], baseSubject: 's1', date: 2 }),
      t(3, { messageId: '<c>', references: ['<y>'], baseSubject: 's2', date: 3 }),
      t(4, { messageId: '<a>', baseSubject: 's3', date: 4 }),
      t(5, { baseSubject: '', date: 5 }),
      t(6, { messageId: '<f>', references: ['<f>'], baseSubject: 's4', date: 6 }),
      t(7, { messageId: '<g>', inReplyTo: '<c>', baseSubject: 's2', isReply: true, date: 7 }),
    ])
    assert.deepEqual(shape(tree), [[null, [1, 2]], [3, [7]], 4, 5, 6])
  })
  it('REFERENCES: a message ends a presumed parent link; ties sort by UID', () => {
    const tree = references([
      t(2, { messageId: '<m>', references: ['<a>', '<b>'], baseSubject: 'x', date: 1 }),
      t(1, { messageId: '<b>', baseSubject: 'y', date: 1 }),
      t(3, { messageId: '<c>', references: ['<b>', '<a>'], baseSubject: 'z', date: 1 }),
      t(4, { messageId: '<d>', references: ['<z>', '<m>'], baseSubject: 'w', date: 3 }),
      t(5, { messageId: '<e>', references: ['<m>', '<b>'], baseSubject: 'v', date: 4 }),
    ])
    assert.deepEqual(shape(tree), [[1, [[2, [4]], 3, 5]]])
  })
  it('REFERENCES breaks loops and keeps an existing parent link', () => {
    const tree = references([
      t(1, { messageId: '<a>', references: ['<b>'], baseSubject: 'x', date: 1 }),
      t(2, { messageId: '<b>', references: ['<a>'], baseSubject: 'y', date: 2 }),
      t(3, { messageId: '<c>', references: ['<q>', '<a>'], baseSubject: 'z', date: 3 }),
    ])
    assert.deepEqual(shape(tree), [[2, [[1, [3]]]]])
  })
  it('REFERENCES merges roots by subject: dummies, replies under originals, else a new dummy', () => {
    const tree = references([
      t(1, { messageId: '<1>', references: ['<d1>'], baseSubject: 'dd', date: 1 }),
      t(2, { messageId: '<2>', references: ['<d1>'], baseSubject: 'dd', date: 2 }),
      t(3, { messageId: '<3>', references: ['<d2>'], baseSubject: 'dd', date: 3 }),
      t(4, { messageId: '<4>', references: ['<d2>'], baseSubject: 'dd', date: 4 }),
      t(5, { messageId: '<5>', baseSubject: 'dm', date: 5 }),
      t(6, { messageId: '<6>', references: ['<d3>'], baseSubject: 'dm', date: 6 }),
      t(7, { messageId: '<7>', references: ['<d3>'], baseSubject: 'dm', date: 7 }),
      t(8, { messageId: '<8>', baseSubject: 'rr', isReply: true, date: 8 }),
      t(9, { messageId: '<9>', baseSubject: 'rr', date: 9 }),
      t(10, { messageId: '<10>', baseSubject: 'pp', date: 10 }),
      t(11, { messageId: '<11>', baseSubject: 'pp', date: 11 }),
      t(12, { messageId: '<12>', baseSubject: 'qq', date: 12 }),
      t(13, { messageId: '<13>', baseSubject: 'qq', isReply: true, date: 13 }),
    ])
    assert.deepEqual(shape(tree), [
      [null, [1, 2, 3, 4]],
      [null, [5, 6, 7]],
      [9, [8]],
      [null, [10, 11]],
      [12, [13]],
    ])
  })
  it('REFERENCES links a parent stored after its reply under the parent it names itself', () => {
    const tree = references([
      t(1, { messageId: '<x>', references: ['<a>'], baseSubject: 'x', date: 1 }),
      t(2, { messageId: '<a>', references: ['<p>'], baseSubject: 'a', date: 2 }),
    ])
    assert.deepEqual(shape(tree), [[2, [1]]])
  })
  it('REFERENCES threads a reply chain deeper than the call stack', () => {
    const n = 20_000
    const chain = Array.from({ length: n }, (_, i) =>
      t(i + 1, {
        messageId: `<${i + 1}>`,
        inReplyTo: i ? `<${i}>` : null,
        baseSubject: 'long',
        isReply: i > 0,
        date: i + 1,
      }),
    )
    const tree = references(chain)
    const uids: (Uid | null)[] = []
    for (let level = tree; level.length; level = (level[0] as (typeof tree)[0]).children) {
      assert.equal(level.length, 1)
      uids.push((level[0] as (typeof tree)[0]).uid)
    }
    assert.deepEqual(
      uids,
      chain.map((m) => m.uid),
    )
  })
})

const row = (uid: number, extra: Partial<MessageRow> = {}): MessageRow =>
  ({
    uid,
    flags: [],
    modseq: 1n,
    size: 1,
    internalDate: 0,
    saveDate: null,
    emailId: 'e',
    threadId: 't',
    ...extra,
  }) as MessageRow

describe('METADATA entry names', () => {
  it('a /private entry is private whatever its case (RFC 5464 names are case-insensitive)', () => {
    for (const name of ['/private', '/private/comment', '/PRIVATE/Comment', '/Private'])
      assert.equal(isPrivate(name), true, name)
    for (const name of ['/shared/comment', '/privately', '/SHARED/private']) assert.equal(isPrivate(name), false, name)
  })
})

describe('query helpers', () => {
  it('needs the index only for text, header and sent-date keys', () => {
    assert.equal(
      needsIndex({ op: 'not', of: { key: 'date', field: 'sentDate', cmp: 'on', day: 'x', tzOffsetMinutes: 0 } }),
      true,
    )
    assert.equal(
      needsIndex({ op: 'and', of: [{ key: 'date', field: 'internalDate', cmp: 'on', day: 'x', tzOffsetMinutes: 0 }] }),
      false,
    )
    assert.equal(needsIndex({ key: 'header', name: 'x', value: '' }), true)
  })
  it('refuses index keys on a row without its index; sorts ties by UID', () => {
    assert.throws(() => matchesQuery({ key: 'text', field: 'body', value: 'x' }, row(1), 0), code('STORE_INVARIANT'))
    const idx = { sort: { size: 1 } } as unknown as MessageIndex
    assert.deepEqual(
      sortRows([row(3, { index: idx }), row(1, { index: idx })], [{ key: 'size', reverse: false }]),
      [1, 3],
    )
  })
})

describe('SENT* dates', () => {
  it('reads the zone of the Date header, so the day is the one the sender wrote', () => {
    const row = {
      uid: 1,
      internalDate: 0,
      saveDate: null,
      index: { sort: { date: Date.UTC(2007, 2, 24, 21) }, envelope: { date: 'Sat, 24 Mar 2007 23:00:00 +0200' } },
    } as unknown as MessageRow
    const on = (day: string) =>
      matchesQuery({ key: 'date', field: 'sentDate', cmp: 'on', day, tzOffsetMinutes: 0 }, row, 0)
    assert.equal(on('2007-03-24'), true)
    const utc = {
      ...row,
      index: { ...row.index, envelope: { date: 'Sat, 24 Mar 2007 23:00:00 GMT' } },
    } as unknown as MessageRow
    assert.equal(
      matchesQuery({ key: 'date', field: 'sentDate', cmp: 'on', day: '2007-03-24', tzOffsetMinutes: 0 }, utc, 0),
      true,
    )
  })
})
