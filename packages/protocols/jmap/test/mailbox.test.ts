import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

describe('Mailbox', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  const byName = async () => {
    const list = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    return Object.fromEntries(list.map((m) => [m.name, m]))
  }

  it('creates nested mailboxes with creation-id parents, roles and subscription', async () => {
    const r = only(
      await h.call([
        [
          'Mailbox/set',
          {
            accountId: A,
            create: {
              p: { name: 'Projects', isSubscribed: true },
              c: { name: 'Haraka', parentId: '#p' },
              f: { name: 'Flagged', role: 'flagged' },
            },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(Object.keys(r.created).sort(), ['c', 'f', 'p'])
    assert.equal(r.created.p.isSubscribed, true)
    const m = await byName()
    assert.equal(m.Haraka.parentId, r.created.p.id)
    assert.equal(m.Flagged.role, 'flagged')
    assert.equal(m.Projects.isSubscribed, true)
  })

  it('refuses bad creates', async () => {
    const r = only(
      await h.call([
        [
          'Mailbox/set',
          {
            accountId: A,
            create: {
              slash: { name: 'a/b' },
              empty: { name: '' },
              parent: { name: 'x', parentId: 'nope' },
              role: { name: 'x', role: 'bogus' },
              used: { name: 'x', role: 'trash' },
              extra: { name: 'x', colour: 'red' },
              dup: { name: 'Projects' },
            },
          },
          's',
        ],
      ]),
    )
    for (const k of ['slash', 'empty', 'parent', 'role', 'used', 'extra'])
      assert.equal(r.notCreated[k].type, 'invalidProperties', k)
    assert.equal(r.notCreated.dup.type, 'alreadyExists')
  })

  it('renames, moves, subscribes and refuses read-only changes', async () => {
    const m = await byName()
    const r = only(
      await h.call([
        [
          'Mailbox/set',
          {
            accountId: A,
            update: {
              [m.Haraka.id]: { name: 'Haraka v4', parentId: null },
              [m.Projects.id]: { isSubscribed: false },
              [m.Inbox.id]: { name: 'Elsewhere' },
              [m.Sent.id]: { role: 'trash' },
              [m.Trash.id]: { sortOrder: -1 },
              [m.Archive.id]: { colour: 'red' },
              [m.Flagged.id]: { parentId: m.Flagged.id },
              [m.Junk.id]: { isSubscribed: 'yes' },
              nope: { name: 'x' },
            },
          },
          's',
        ],
      ]),
    )
    assert.ok(m.Haraka.id in r.updated && m.Projects.id in r.updated)
    assert.equal(r.notUpdated[m.Inbox.id].type, 'forbidden')
    assert.equal(r.notUpdated.nope.type, 'notFound')
    for (const k of [m.Sent.id, m.Trash.id, m.Archive.id, m.Flagged.id, m.Junk.id])
      assert.equal(r.notUpdated[k].type, 'invalidProperties')
    const after = await byName()
    assert.equal(after['Haraka v4'].parentId, null)
    assert.equal(after.Projects.isSubscribed, false)
  })

  it('changes roles and sort orders', async () => {
    const m = await byName()
    const r = only(
      await h.call([
        [
          'Mailbox/set',
          {
            accountId: A,
            create: { s: { name: 'Sorted', sortOrder: 5 } },
            update: {
              [m.Archive.id]: { role: null, sortOrder: 9 },
              [m.Projects.id]: { role: 'archive' },
              [m.Inbox.id]: { role: 'trash' },
              [m.Junk.id]: { role: 'inbox' },
              [m.Sent.id]: { role: 'nonsense' },
              [m.Drafts.id]: { role: 'trash' },
            },
          },
          's',
        ],
      ]),
    )
    assert.equal(r.created.s.sortOrder, 5)
    assert.ok(m.Archive.id in r.updated && m.Projects.id in r.updated)
    for (const k of [m.Inbox.id, m.Junk.id, m.Sent.id, m.Drafts.id])
      assert.equal(r.notUpdated[k].type, 'invalidProperties')
    const after = await byName()
    assert.deepEqual([after.Archive.role, after.Archive.sortOrder], [null, 9])
    assert.equal(after.Projects.role, 'archive')
  })

  it('queries with filters, sorts and trees', async () => {
    const m = await byName()
    const tree = only(
      await h.call([['Mailbox/query', { accountId: A, sortAsTree: true, sort: [{ property: 'name' }] }, 'q']]),
    )
    assert.equal(tree.ids.length, Object.keys(m).length)
    const roles = only(await h.call([['Mailbox/query', { accountId: A, filter: { hasAnyRole: true } }, 'q']]))
    assert.equal(roles.ids.length, 7)
    const named = only(
      await h.call([
        [
          'Mailbox/query',
          {
            accountId: A,
            filter: { operator: 'OR', conditions: [{ name: 'proj' }, { role: 'inbox' }] },
            sort: [{ property: 'sortOrder', isAscending: false }],
            position: 0,
            limit: 1,
          },
          'q',
        ],
      ]),
    )
    assert.equal(named.ids.length, 1)
    assert.equal(named.total, 2)
    const not = only(
      await h.call([
        [
          'Mailbox/query',
          {
            accountId: A,
            filter: {
              operator: 'AND',
              conditions: [{ operator: 'NOT', conditions: [{ isSubscribed: true }] }, { parentId: null }],
            },
            filterAsTree: true,
          },
          'q',
        ],
      ]),
    )
    assert.ok(not.ids.includes(m.Projects.id))
    const errs = await h.call([
      ['Mailbox/query', { accountId: A, filter: { colour: 'x' } }, 'a'],
      ['Mailbox/query', { accountId: A, filter: { operator: 'XOR', conditions: [] } }, 'b'],
      ['Mailbox/query', { accountId: A, sort: [{ property: 'colour' }] }, 'c'],
      ['Mailbox/query', { accountId: A, sort: 'name' }, 'd'],
      ['Mailbox/query', { accountId: A, sort: [{ nope: 1 }] }, 'e'],
      ['Mailbox/queryChanges', { accountId: A, sinceQueryState: 'x' }, 'f'],
      ['Mailbox/query', { accountId: A, limit: -1 }, 'g'],
    ])
    assert.deepEqual(
      errs.map((e) => e[1].type),
      [
        'unsupportedFilter',
        'unsupportedFilter',
        'unsupportedSort',
        'invalidArguments',
        'invalidArguments',
        'cannotCalculateChanges',
        'invalidArguments',
      ],
    )
  })

  it('pages from the end, orders creates by reference, and follows query changes', async () => {
    const all = only(await h.call([['Mailbox/query', { accountId: A, sort: [{ property: 'name' }] }, 'q']]))
    const last = only(
      await h.call([['Mailbox/query', { accountId: A, sort: [{ property: 'name' }], position: -1 }, 'q']]),
    )
    assert.deepEqual([last.position, last.ids], [all.ids.length - 1, [all.ids.at(-1)]])
    const made = only(
      await h.call([
        ['Mailbox/set', { accountId: A, create: { z: { name: 'Zed', parentId: '#y' }, y: { name: 'Why' } } }, 's'],
      ]),
    )
    assert.deepEqual(Object.keys(made.created).sort(), ['y', 'z'])
    const qc = only(
      await h.call([
        [
          'Mailbox/queryChanges',
          {
            accountId: A,
            sinceQueryState: all.queryState,
            sort: [{ property: 'name' }],
            calculateTotal: true,
            maxChanges: 10,
          },
          'c',
        ],
      ]),
    )
    assert.deepEqual(qc.added.map((a: Json) => a.id).sort(), [made.created.y.id, made.created.z.id].sort())
    assert.equal(qc.total, all.ids.length + 2)
    const [tooMany] = await h.call([
      ['Mailbox/queryChanges', { accountId: A, sinceQueryState: all.queryState, maxChanges: 1 }, 'c'],
    ])
    assert.equal(tooMany[1].type, 'tooManyChanges')
    // a whole Mailbox object from /get, server-set values included, is a valid patch (RFC 8620 §5.3)
    const got = only(await h.call([['Mailbox/get', { accountId: A, ids: [made.created.y.id] }, 'g']])).list[0]
    const up = only(
      await h.call([['Mailbox/set', { accountId: A, update: { [got.id]: { ...got, name: 'Why Not' } } }, 'u']]),
    )
    assert.ok(got.id in up.updated)
  })

  it('destroys mailboxes: children first, refuses mail unless asked', async () => {
    const m = await byName()
    await h.deliver(message({ subject: 'in projects' }), { mailbox: 'Projects' })
    const state = only(await h.call([['Mailbox/get', { accountId: A, ids: [] }, 'm']])).state
    const refused = only(
      await h.call([['Mailbox/set', { accountId: A, destroy: [m.Projects.id, m.Inbox.id, 'nope'] }, 'd']]),
    )
    assert.equal(refused.notDestroyed[m.Projects.id].type, 'mailboxHasEmail')
    assert.equal(refused.notDestroyed[m.Inbox.id].type, 'forbidden')
    assert.equal(refused.notDestroyed.nope.type, 'notFound')
    await h.call([['Mailbox/set', { accountId: A, create: { k: { name: 'Kid', parentId: m.Projects.id } } }, 'c']])
    const child = only(
      await h.call([['Mailbox/set', { accountId: A, destroy: [m.Projects.id], onDestroyRemoveEmails: true }, 'd']]),
    )
    assert.equal(child.notDestroyed[m.Projects.id].type, 'mailboxHasChild')
    const kid = (await byName()).Kid
    const both = only(
      await h.call([
        ['Mailbox/set', { accountId: A, destroy: [m.Projects.id, kid.id], onDestroyRemoveEmails: true }, 'd'],
      ]),
    )
    assert.deepEqual(both.destroyed.sort(), [m.Projects.id, kid.id].sort())
    const ch = only(await h.call([['Mailbox/changes', { accountId: A, sinceState: state }, 'c']]))
    assert.ok(ch.destroyed.includes(m.Projects.id))
    assert.deepEqual(ch.created, [])
    const stale = await h.call([
      ['Mailbox/set', { accountId: A, ifInState: 'stale', destroy: [] }, 's'],
      ['Mailbox/changes', { accountId: A, sinceState: 'bogus' }, 'c'],
      ['Mailbox/changes', { accountId: A, sinceState: '0', maxChanges: 0 }, 'z'],
      ['Mailbox/get', { accountId: A, ids: ['nope'], properties: ['name', 'colour'] }, 'g'],
    ])
    assert.deepEqual(
      stale.map((s) => s[1].type),
      ['stateMismatch', 'cannotCalculateChanges', 'invalidArguments', 'invalidArguments'],
    )
  })

  it('pages Mailbox/changes with maxChanges', async () => {
    const start = only(await h.call([['Mailbox/get', { accountId: A, ids: [] }, 'm']])).state
    await h.call([
      ['Mailbox/set', { accountId: A, create: { a: { name: 'A1' }, b: { name: 'B1' }, c: { name: 'C1' } } }, 's'],
    ])
    const seen = new Set<string>()
    let state = start
    for (let i = 0; i < 5; i++) {
      const ch = only(await h.call([['Mailbox/changes', { accountId: A, sinceState: state, maxChanges: 1 }, 'c']]))
      for (const id of ch.created) seen.add(id)
      state = ch.newState
      if (!ch.hasMoreChanges) break
    }
    assert.equal(seen.size, 3)
  })
})
