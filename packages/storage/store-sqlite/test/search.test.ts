import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AccountDriver } from '@haraka/store'
import type { AccountId, BlobId, MailboxId } from '@haraka/core'
import { createMemoryDriver, type NewMessage, type SearchQuery, uidSet } from '@haraka/store'
import { createSqliteDriver } from '@haraka/store-sqlite'
import { buildFixtureIndex } from '../../../../conformance/store/fixture-index.ts'
import { collect, message } from '../../../../conformance/store/kit.ts'

const ACCOUNT = 'search' as AccountId
const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }
/** Above the messages one prefiltered search step examines, so queries cross step boundaries. */
const FILLER = 4_500

interface Text {
  readonly subject?: string
  readonly from?: string
  readonly headers?: { name: string; value: string }[]
  readonly body?: string
}

function newMessage(n: number, text: Text = {}, flags: string[] = []): NewMessage {
  const blob = `b${n}` as BlobId
  const index = buildFixtureIndex(Buffer.from(message(n)), blob, Date.UTC(2026, 0, 1))
  return {
    blob,
    index: { ...index, text: { ...index.text, ...text } },
    flags,
    internalDate: Date.UTC(2026, 0, 1) + n,
  }
}

/** The messages whose text sits at the edges of the SQL prefilter: case folding, JSON escaping, non-ASCII. */
const SPECIAL: Text[] = [
  { subject: '\u0130stanbul trip' },
  { subject: 'Temperature in \u212A' },
  { subject: 'Café ÉCLAIR' },
  { headers: [{ name: 'X-Quote', value: 'say "hi" \\o/ tab\there' }] },
  { headers: [{ name: 'X-Empty', value: '' }], body: 'line one\nSTRASSE straße' },
  { from: 'Ödön <odon@example.hu>', body: 'ΑΣ final sigma' },
  { headers: [{ name: 'Subject', value: 'name","value' }] },
]

async function fill(d: AccountDriver, inbox: MailboxId) {
  for (let start = 1; start <= FILLER; start += 500)
    await d.append(
      inbox,
      Array.from({ length: Math.min(500, FILLER - start + 1) }, (_, i) =>
        newMessage(start + i, {}, (start + i) % 3 ? ['\\Seen'] : []),
      ),
    )
  await d.append(
    inbox,
    SPECIAL.map((t, i) => newMessage(FILLER + 1 + i, t, i % 2 ? ['\\Deleted', 'Later'] : [])),
  )
  await d.setFlags(inbox, uidSet([10, 4000]), { op: 'add', flags: ['\\Deleted'] }, null)
  await d.expunge(inbox, uidSet([10, 4000]))
}

const QUERIES: SearchQuery[] = [
  { key: 'text', field: 'subject', value: 'istanbul' },
  { key: 'text', field: 'subject', value: '\u0130STANBUL' },
  { key: 'text', field: 'subject', value: 'i' },
  { key: 'text', field: 'subject', value: 'in k' },
  { key: 'text', field: 'subject', value: 'k' },
  { key: 'text', field: 'subject', value: 'café éclair' },
  { key: 'text', field: 'subject', value: 'É' },
  { key: 'text', field: 'subject', value: 'message 4321' },
  { key: 'text', field: 'from', value: 'ödön' },
  { key: 'text', field: 'from', value: 'S4499@' },
  { key: 'text', field: 'to', value: 'alice' },
  { key: 'text', field: 'cc', value: 'nobody' },
  { key: 'text', field: 'bcc', value: '' },
  { key: 'text', field: 'body', value: 'strasse' },
  { key: 'text', field: 'body', value: 'STRAßE' },
  { key: 'text', field: 'body', value: 'ας' },
  { key: 'text', field: 'text', value: 'body 77\r' },
  { key: 'text', field: 'text', value: 'HI" \\O' },
  { key: 'header', name: 'x-quote', value: '"hi"' },
  { key: 'header', name: 'X-QUOTE', value: 'tab\th' },
  { key: 'header', name: 'x-empty', value: '' },
  { key: 'header', name: 'subject', value: '","' },
  { key: 'header', name: 'subject', value: 'name' },
  { key: 'header', name: 'message-id', value: '<m4321@' },
  { key: 'header', name: 'x-ünicode', value: '' },
  { op: 'not', of: { key: 'text', field: 'subject', value: 'message' } },
  {
    op: 'or',
    of: [
      { key: 'text', field: 'subject', value: 'trip' },
      { key: 'header', name: 'x-quote', value: 'HI' },
    ],
  },
  {
    op: 'or',
    of: [
      { key: 'text', field: 'subject', value: 'trip' },
      { key: 'uid', set: uidSet([3]) },
    ],
  },
  {
    op: 'and',
    of: [
      { key: 'text', field: 'subject', value: 'message 1' },
      { key: 'flag', flag: '\\Seen', present: false },
      { key: 'size', larger: 1 },
    ],
  },
  {
    op: 'and',
    of: [
      { key: 'flag', flag: '\\Deleted', present: true },
      { key: 'flag', flag: 'later', present: true },
    ],
  },
  { key: 'flag', flag: '\\Seen', present: true },
  { key: 'date', field: 'sentDate', cmp: 'on', day: '2026-03-02', tzOffsetMinutes: 0 },
]

describe('store-sqlite search prefilter', () => {
  let dir: string
  const drivers: { name: string; d: AccountDriver; inbox: MailboxId; close(): Promise<void> }[] = []
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h4t-search-'))
    for (const [name, driver] of [
      ['memory', createMemoryDriver()],
      ['sqlite', createSqliteDriver({ dir, pageSize: 300 })],
    ] as const) {
      await driver.createAccount(ACCOUNT, INIT)
      const d = await driver.open(ACCOUNT)
      const inbox = (await d.mailboxes())[0]?.id as MailboxId
      await fill(d, inbox)
      drivers.push({ name, d, inbox, close: () => driver.close() })
    }
  })
  after(async () => {
    for (const x of drivers) await x.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('finds what the in-memory evaluator finds, across step boundaries', async () => {
    for (const q of QUERIES) {
      const [mem, sql] = await Promise.all(drivers.map((x) => x.d.query(x.inbox, q)))
      assert.deepEqual(sql, mem, JSON.stringify(q))
    }
    const [mem] = drivers
    const s = FILLER
    const expect = async (q: SearchQuery, uids: number[]) =>
      assert.deepEqual(await mem?.d.query(mem.inbox, q), uidSet(uids), JSON.stringify(q))
    await expect({ key: 'text', field: 'subject', value: 'i' }, [s + 1, s + 2, s + 3])
    await expect({ key: 'text', field: 'subject', value: '\u0130STANBUL' }, [s + 1])
    await expect({ key: 'text', field: 'subject', value: 'k' }, [s + 2])
    await expect({ key: 'text', field: 'subject', value: 'É' }, [s + 3])
    await expect({ key: 'text', field: 'text', value: 'HI" \\O' }, [s + 4])
    await expect({ key: 'header', name: 'subject', value: '","' }, [s + 7])
    await expect({ key: 'header', name: 'message-id', value: '<m4321@' }, [4321])
  })

  it('reads the same pages and the full index back for sparse and dense UID sets', async () => {
    const sets = [
      uidSet([1, 2, 3, 9, 10, 11, 600, 3999, 4000, 4001, FILLER + 7]),
      { ranges: [[1, 0xffff_ffff]] as [number, number][] },
      { ranges: Array.from({ length: 700 }, (_, i) => [i * 6 + 1, i * 6 + 2] as [number, number]) },
      {
        ranges: [
          [5, 900],
          [902, 902],
          [950, 4100],
        ] as [number, number][],
      },
      uidSet([]),
    ]
    for (const set of sets) {
      const [mem, sql] = await Promise.all(drivers.map((x) => collect(x.d.meta(x.inbox, set, ['flags', 'modseq']))))
      assert.deepEqual(sql, mem)
    }
    const want = uidSet([2, FILLER + 4])
    const [mem, sql] = await Promise.all(drivers.map((x) => collect(x.d.meta(x.inbox, want, ['index']))))
    assert.deepEqual(sql, mem)
    assert.equal(sql?.[1]?.index?.text.headers[0]?.value, 'say "hi" \\o/ tab\there')
    const tail = { ranges: [[FILLER - 400, FILLER + 10]] as [number, number][] }
    const [memTail, sqlTail] = await Promise.all(drivers.map((x) => collect(x.d.meta(x.inbox, tail, ['envelope']))))
    assert.equal(sqlTail?.length, 408)
    assert.deepEqual(sqlTail, memTail)
    const [memIndex, sqlIndex] = await Promise.all(drivers.map((x) => collect(x.d.meta(x.inbox, tail, ['index']))))
    assert.equal(sqlIndex?.length, 408)
    assert.deepEqual(sqlIndex, memIndex)
  })

  it('reports the first unseen UID and the keywords in use', async () => {
    const [mem, sql] = await Promise.all(drivers.map((x) => x.d.status(x.inbox)))
    assert.equal(sql?.firstUnseen, 3)
    assert.deepEqual({ ...sql, uidValidity: 0 }, { ...mem, uidValidity: 0 })
    assert.deepEqual(sql?.keywords, ['Later'])
  })
})
