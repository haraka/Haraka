import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, Modseq } from '@haraka/core'
import {
  type AccountDriver,
  createMemoryDriver,
  type MailStoreDriver,
  type NewMessage,
  type SearchQuery,
  StoreError,
  uidRange,
  uidSet,
} from '@haraka/store'
import { createPostgresDriver } from '@haraka/store-postgres'
import { collect } from '../../../../conformance/store/kit.ts'
import { freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { newMessage } from './support/workload.ts'

const ALICE = 'alice' as AccountId
const server = lazyPostgres()
after(() => server.stop())

const clock = () => () => 1_800_000_000_000
const ids = () => {
  let n = 0
  return (kind: 'email' | 'thread') => `${kind}${++n}`
}

type Outcome = { ok: unknown } | { error: string }

async function outcome(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: normalise(await fn()) }
  } catch (err) {
    if (err instanceof StoreError) return { error: err.code }
    throw err
  }
}

/** Metadata values and pages to comparable plain data. */
function normalise(v: unknown): unknown {
  if (v instanceof Uint8Array && !(v instanceof Uint32Array)) return Buffer.from(v).toString('hex')
  if (Array.isArray(v)) return v.map(normalise)
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, normalise(x)]))
  if (v && typeof v === 'object' && !(v instanceof Uint32Array))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalise(x)]))
  return v
}

/**
 * The same calls on the in-memory reference driver and on store-postgres must give the same results and the same
 * errors, read by read (the contract kit checks scenarios; this checks every field of every read).
 */
describe('store-postgres behaves like the in-memory reference', () => {
  const pair: { name: string; driver: MailStoreDriver; d?: AccountDriver }[] = []
  before(async () => {
    const pageSize = 2
    pair.push({ name: 'memory', driver: createMemoryDriver({ pageSize, now: clock(), newId: ids() }) })
    const pg = createPostgresDriver({
      connectionString: await server.url(),
      schema: freshSchema(),
      pageSize,
      now: clock(),
      newId: ids(),
    })
    await pg.migrate()
    pair.push({ name: 'postgres', driver: pg })
    for (const p of pair) {
      await p.driver.createAccount(ALICE, {
        mailboxes: [
          { name: 'INBOX', specialUse: [] },
          { name: 'Sent', specialUse: ['\\Sent'] },
          { name: 'inbox/Lists', specialUse: [] },
        ],
      })
      p.d = await p.driver.open(ALICE)
    }
  })
  after(async () => {
    for (const p of pair) await p.driver.close()
  })

  const same = async (what: string, fn: (d: AccountDriver) => Promise<unknown>) => {
    const [mem, pg] = await Promise.all(pair.map((p) => outcome(() => fn(p.d as AccountDriver))))
    assert.deepStrictEqual(pg, mem, what)
    return mem
  }

  const QUERIES: SearchQuery[] = [
    { key: 'all' },
    { op: 'and', of: [] },
    { op: 'or', of: [] },
    { key: 'uid', set: uidSet([]) },
    { key: 'uid', set: { ranges: [[2, 0xffff_ffff]] } },
    { key: 'flag', flag: 'WORK', present: true },
    { op: 'not', of: { key: 'flag', flag: '\\seen', present: true } },
    { key: 'size', larger: 10, smaller: 100_000 },
    { key: 'date', field: 'internalDate', cmp: 'since', day: '2027-01-15', tzOffsetMinutes: 120 },
    { key: 'date', field: 'saveDate', cmp: 'on', day: '2027-01-15', tzOffsetMinutes: 0 },
    { key: 'date', field: 'sentDate', cmp: 'before', day: '2026-03-03', tzOffsetMinutes: -60 },
    { key: 'date', field: 'internalDate', cmp: 'before', day: '2026-1-5', tzOffsetMinutes: 0 },
    { key: 'date', field: 'internalDate', cmp: 'on', day: '2026-02-30', tzOffsetMinutes: 0 },
    { key: 'age', cmp: 'younger', seconds: 1e9 },
    { key: 'modseq', min: 12n },
    { key: 'emailId', id: 'email3' as never },
    { key: 'threadId', id: 'thread2' as never },
    { key: 'text', field: 'subject', value: 'MESSAGE 2' },
    {
      op: 'or',
      of: [
        { key: 'text', field: 'body', value: 'body 1' },
        { key: 'flag', flag: '\\Deleted', present: true },
      ],
    },
    { op: 'not', of: { key: 'header', name: 'message-id', value: 'm3@' } },
    {
      op: 'and',
      of: [
        { key: 'semantic', text: 'x' },
        { key: 'uid', set: uidSet([1]) },
      ],
    },
    { op: 'or', of: [{ key: 'all' }, { key: 'semantic', text: 'x' }] },
  ]

  const snapshot = async (label: string) => {
    const boxes = (await same(`${label}: mailboxes`, (d) => d.mailboxes())) as { ok: { id: MailboxId }[] }
    for (const { id } of boxes.ok) {
      await same(`${label}: status ${id}`, (d) => d.status(id))
      await same(`${label}: uids ${id}`, (d) => d.uids(id))
      await same(`${label}: meta ${id}`, (d) =>
        collect(
          d.meta(id, uidRange(1, 0xffff_ffff), [
            'flags',
            'modseq',
            'internalDate',
            'saveDate',
            'size',
            'blob',
            'ids',
            'envelope',
            'bodyStructure',
            'preview',
            'sort',
            'thread',
            'index',
          ]),
        ),
      )
      await same(`${label}: meta subset ${id}`, (d) => collect(d.meta(id, uidSet([1, 3, 9]), ['flags'])))
      for (const since of [0n, 10n, 20n]) {
        await same(`${label}: changedUids ${id} ${since}`, (d) => collect(d.changedUids(id, since)))
        await same(`${label}: vanished ${id} ${since}`, (d) => d.vanished(id, since))
        await same(`${label}: vanished within ${id} ${since}`, (d) => d.vanished(id, since, uidSet([1, 2, 5, 6, 7])))
      }
      for (const q of QUERIES)
        await same(`${label}: query ${id} ${JSON.stringify(q, (_k, v) => (typeof v === 'bigint' ? `${v}` : v))}`, (d) =>
          d.query(id, q),
        )
      await same(`${label}: sort ${id}`, (d) =>
        d.sort(
          id,
          [
            { key: 'subject', reverse: true },
            { key: 'size', reverse: false },
          ],
          uidRange(1, 0xffff_ffff),
        ),
      )
      await same(`${label}: acl ${id}`, (d) => d.getAcl(id))
      await same(`${label}: metadata ${id}`, (d) => d.getMetadata(id, ['/private', '/shared'], { depth: 'infinity' }))
    }
    await same(`${label}: query account`, (d) => d.query(null, { key: 'text', field: 'subject', value: 'message' }))
    await same(`${label}: server metadata`, (d) =>
      d.getMetadata(null, ['/shared/a', '/private'], { depth: 1, maxSize: 3 }),
    )
    await same(`${label}: subscriptions`, (d) => d.subscriptions())
    await same(`${label}: quota`, (d) => d.quota())
    await same(`${label}: highest`, (d) => d.highestModseq())
    for (const since of [0n, 5n, 15n, 1000n])
      for (const limit of [1, 3, 1000])
        await same(`${label}: changes ${since}/${limit}`, (d) => d.changesSince(since, limit))
    await same(`${label}: blobs`, (d) => collect(d.blobs()))
    await same(`${label}: verify`, (d) => d.verify())
  }

  const memory = () => (pair[0] as { d: AccountDriver }).d
  const id = async (name: string) => ((await memory().mailboxes()).find((m) => m.name === name) as { id: MailboxId }).id

  it('gives the same reads and errors through a scripted session', async () => {
    const inbox = await id('INBOX')
    const sent = await id('Sent')
    const msgs = [1, 2, 3, 4, 5].map((n) => newMessage(`${n}`, n % 2 ? ['Work', '\\Seen'] : ['work', '$Later']))
    await same('append', (d) => d.append(inbox, msgs.slice(0, 3)))
    await same('append one', (d) => d.append(inbox, msgs.slice(3)))
    await same('append none', (d) => d.append(sent, []))
    await same('append bad flag', (d) => d.append(inbox, [{ ...(msgs[0] as NewMessage), flags: ['a b'] }]))
    await same('append bad date', (d) =>
      d.append(inbox, [{ ...(msgs[0] as NewMessage), internalDate: Number.POSITIVE_INFINITY }]),
    )
    await same('append nowhere', (d) => d.append('77' as MailboxId, msgs.slice(0, 1)))
    await same('append not an id', (d) => d.append('x' as MailboxId, msgs.slice(0, 1)))
    await snapshot('appended')
    await same('flags add', (d) => d.setFlags(inbox, uidRange(1, 9), { op: 'add', flags: ['\\Flagged', 'WORK'] }, null))
    await same('flags remove', (d) => d.setFlags(inbox, uidSet([2, 4]), { op: 'remove', flags: ['\\flagged'] }, null))
    await same('flags cond', (d) => d.setFlags(inbox, uidRange(1, 5), { op: 'replace', flags: ['\\Deleted'] }, 9n))
    await same('flags noop', (d) => d.setFlags(inbox, uidRange(1, 5), { op: 'add', flags: [] }, null))
    await same('flags bad', (d) => d.setFlags(inbox, uidRange(1, 5), { op: 'add', flags: ['\\Nope'] }, null))
    await same('flags nowhere', (d) => d.setFlags('99' as MailboxId, uidRange(1, 5), { op: 'add', flags: [] }, null))
    await same('copy', (d) => d.copy(inbox, uidSet([1, 2, 9]), sent, false))
    await same('move', (d) => d.copy(inbox, uidSet([3]), sent, true))
    await same('self move', (d) => d.copy(sent, uidSet([1]), sent, true))
    await same('copy none', (d) => d.copy(inbox, uidSet([42]), sent, true))
    await same('copy from nowhere', (d) => d.copy('99' as MailboxId, uidSet([1]), sent, true))
    await same('copy to nowhere', (d) => d.copy(inbox, uidSet([1]), '99' as MailboxId, true))
    await snapshot('copied')
    await same('expunge set', (d) => d.expunge(inbox, uidSet([1, 2])))
    await same('expunge all', (d) => d.expunge(inbox, null))
    await same('expunge none', (d) => d.expunge(sent, null))
    await same('expunge nowhere', (d) => d.expunge('99' as MailboxId, null))
    const [m6, m7] = [newMessage('6', ['\\Draft']), newMessage('7')]
    await same('replace', (d) => d.replace(sent, 2, m6))
    await same('replace missing', (d) => d.replace(sent, 2, m7))
    await same('replace nowhere', (d) => d.replace('99' as MailboxId, 2, m7))
    await same('create', (d) => d.createMailbox('A/B/C', { specialUse: ['\\Archive'] }))
    await same('create again', (d) => d.createMailbox('a/B/C', {}))
    await same('create exists', (d) => d.createMailbox('A/B', {}))
    await same('create bad', (d) => d.createMailbox('A//B', {}))
    const a = await id('A')
    await same('copy into A', (d) => d.copy(sent, uidRange(1, 9), a, false))
    await same('rename subtree', (d) => d.renameMailbox(a, 'Z/A'))
    await same('rename into self', (d) => d.renameMailbox(a, 'Z/A/B/x'))
    await same('rename onto existing', (d) => d.renameMailbox(a, 'Sent'))
    await same('rename nowhere', (d) => d.renameMailbox('99' as MailboxId, 'Q'))
    await same('rename INBOX', (d) => d.renameMailbox(inbox, 'Old/Inbox'))
    await same('rename empty INBOX', (d) => d.renameMailbox(inbox, 'Older'))
    await same('subscribe', (d) => d.setSubscribed('Z/A', true))
    await same('subscribe again', (d) => d.setSubscribed('Z/A', true))
    await same('subscribe ghost', (d) => d.setSubscribed('Ghost', true))
    await same('unsubscribe', (d) => d.setSubscribed('Sent', false))
    await same('unsubscribe ghost', (d) => d.setSubscribed('Nope', false))
    await same('acl', (d) => d.setAcl(sent, { identifier: 'bob', rights: 'rlwrs' }))
    await same('acl 2', (d) => d.setAcl(sent, { identifier: 'anyone', rights: 'l' }))
    await same('acl replace', (d) => d.setAcl(sent, { identifier: 'bob', rights: 'l' }))
    await same('acl delete', (d) => d.setAcl(sent, { identifier: 'anyone', rights: null }))
    await same('acl nowhere', (d) => d.setAcl('99' as MailboxId, { identifier: 'x', rights: 'l' }))
    await same('acl get nowhere', (d) => d.getAcl('99' as MailboxId))
    const v = (s: string) => Buffer.from(s)
    await same('metadata', (d) =>
      d.setMetadata(sent, [
        { name: '/private/A', value: v('1') },
        { name: '/shared/a/b', value: v('22') },
      ]),
    )
    await same('metadata server', (d) =>
      d.setMetadata(null, [
        { name: '/shared/a/b/c', value: v('1') },
        { name: '/shared/a', value: v('333') },
        { name: '/shared/a/b', value: v('1') },
      ]),
    )
    await same('metadata none', (d) => d.setMetadata(null, []))
    await same('metadata delete', (d) => d.setMetadata(sent, [{ name: '/private/a', value: null }]))
    await same('metadata bad', (d) => d.setMetadata(sent, [{ name: 'private', value: null }]))
    await same('metadata nowhere', (d) => d.setMetadata('99' as MailboxId, []))
    await same('metadata get nowhere', (d) => d.getMetadata('99' as MailboxId, ['/private'], { depth: 0 }))
    await same('metadata get bad', (d) => d.getMetadata(null, ['/x'], { depth: 0 }))
    await same('status nowhere', (d) => d.status('99' as MailboxId))
    await same('uids nowhere', (d) => d.uids('99' as MailboxId))
    await same('meta nowhere', (d) => collect(d.meta('99' as MailboxId, uidSet([1]), [])))
    await same('changed nowhere', (d) => collect(d.changedUids('99' as MailboxId, 0n)))
    await same('vanished nowhere', (d) => d.vanished('99' as MailboxId, 0n))
    await same('query nowhere', (d) => d.query('99' as MailboxId, { key: 'all' }))
    await same('sort nowhere', (d) => d.sort('99' as MailboxId, [], uidSet([1])))
    await snapshot('mailboxes')
    await same('delete INBOX', (d) => d.deleteMailbox(inbox))
    await same('delete parent', (d) => d.deleteMailbox(a))
    await same('delete nowhere', (d) => d.deleteMailbox('99' as MailboxId))
    await same('delete', async (d) => d.deleteMailbox(await id('Z/A/B/C')))
    await same('delete Old/Inbox', async (d) => d.deleteMailbox(await id('Old/Inbox')))
    await same('trim', (d) => d.trimTombstones(15n))
    await same('trim below', (d) => d.trimTombstones(10n))
    await snapshot('trimmed')
    const high = (await memory().highestModseq()) as Modseq
    await same('trim all', (d) => d.trimTombstones(high + 50n))
    await snapshot('trimmed all')
  })
})
