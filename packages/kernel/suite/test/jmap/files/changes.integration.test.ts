import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { READ, WRITE, type Who, world } from './kit.ts'

const changes = (
  who: Who,
  sinceState: string,
  more: Record<string, unknown> = {},
  account: string = who.acc,
): Promise<Json> => who.m('FileNode/changes', { accountId: account, sinceState, ...more })

describe('FileNode /changes (FILENODE.md §14.11)', () => {
  it('CH01 reports one created, one updated and one destroyed node', async () => {
    const { alice } = await world()
    const b = await alice.file('b')
    const c = await alice.file('c')
    const since = await alice.state()
    const a = await alice.file('a')
    await alice.set({ update: { [b]: { name: 'b2' } } })
    await alice.set({ destroy: [c] })
    const r = await changes(alice, since)
    assert.deepEqual([r.created, r.updated, r.destroyed], [[a], [b], [c]])
  })

  it('CH02 leaves a node created and destroyed in the window out of every list', async () => {
    const { alice } = await world()
    const since = await alice.state()
    const a = await alice.file('a')
    await alice.set({ destroy: [a] })
    const r = await changes(alice, since)
    assert.deepEqual([r.created, r.updated, r.destroyed], [[], [], []])
  })

  it('CH03 reports a node updated twice once, and created then updated as created only', async () => {
    const { alice } = await world()
    const old = await alice.file('old')
    const since = await alice.state()
    await alice.set({ update: { [old]: { name: 'o1' } } })
    await alice.set({ update: { [old]: { name: 'o2' } } })
    const fresh = await alice.file('fresh')
    await alice.set({ update: { [fresh]: { name: 'fresh2' } } })
    const r = await changes(alice, since)
    assert.deepEqual([r.created, r.updated], [[fresh], [old]])
  })

  it('CH04 answers the current state with empty lists and the same state', async () => {
    const { alice } = await world()
    await alice.file('a')
    const state = await alice.state()
    const r = await changes(alice, state)
    assert.deepEqual(
      [r.created, r.updated, r.destroyed, r.oldState, r.newState, r.hasMoreChanges],
      [[], [], [], state, state, false],
    )
  })

  it('CH05 cannot follow an unparsable state, a groupware state or one from the future', async () => {
    const { alice } = await world()
    for (const sinceState of ['junk', 'g1', 'f99999', '1'])
      assert.equal(
        await alice.fails('FileNode/changes', { accountId: alice.acc, sinceState }),
        'cannotCalculateChanges',
        sinceState,
      )
  })

  it('CH06 refuses maxChanges 0', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/changes', { accountId: alice.acc, sinceState: 'f0', maxChanges: 0 }),
      'invalidArguments',
    )
  })

  it('CH07 chains maxChanges pages to the same union as one call', async () => {
    const { alice } = await world()
    const since = await alice.state()
    const ids: string[] = []
    for (let i = 0; i < 7; i++) ids.push(await alice.file(`f${i}`))
    const all = await changes(alice, since)
    const seen: string[] = []
    let state = since
    let pages = 0
    for (;;) {
      const r = await changes(alice, state, { maxChanges: 2 })
      seen.push(...r.created)
      state = r.newState
      pages++
      if (!r.hasMoreChanges) break
    }
    assert.ok(pages > 1)
    assert.deepEqual(seen.toSorted(), all.created.toSorted())
    assert.deepEqual(seen.toSorted(), ids.toSorted())
  })

  it('CH08 cannot follow one commit larger than maxChanges', async () => {
    const { alice } = await world()
    const since = await alice.state()
    const blobId = await alice.upload('x')
    const create = Object.fromEntries(
      [0, 1, 2].map((i) => [`n${i}`, { '@type': 'File', parentId: null, name: `f${i}`, blobId }]),
    )
    await alice.set({ create })
    assert.equal(
      await alice.fails('FileNode/changes', { accountId: alice.acc, sinceState: since, maxChanges: 2 }),
      'cannotCalculateChanges',
    )
  })

  it('CH09 cannot follow a state older than the trimmed log', async () => {
    const { alice, h } = await world()
    const since = await alice.state()
    await alice.file('a')
    await alice.file('b')
    await h.trimFiles(alice.principal.accountId)
    assert.equal(
      await alice.fails('FileNode/changes', { accountId: alice.acc, sinceState: since }),
      'cannotCalculateChanges',
    )
  })

  it('CH10 reports only the renamed Directory, not its 100 descendants', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    await alice.fill(d, 100)
    const since = await alice.state()
    await alice.set({ update: { [d]: { name: 'renamed' } } })
    const r = await changes(alice, since)
    assert.deepEqual([r.created, r.updated, r.destroyed], [[], [d], []])
  })

  it('CH11 reports only the moved Directory within the owner tree', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b')
    await alice.file('f', 'x', a)
    const since = await alice.state()
    await alice.set({ update: { [a]: { parentId: b } } })
    assert.deepEqual((await changes(alice, since)).updated, [a])
  })

  it('CH12 moves the state for a subscription change and writes no row for anyone', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const d = await alice.dir('d')
    await alice.shareGroup(d, READ)
    const bobSince = await bob.state(alice.acc)
    const aliceSince = await alice.state()
    const changedBefore = (await alice.node(d)).changed
    await bob.set({ update: { [d]: { isSubscribed: true } } }, alice.acc)
    const mine = await changes(bob, bobSince, {}, alice.acc)
    assert.deepEqual([mine.created, mine.updated, mine.destroyed], [[], [], []])
    assert.notEqual(mine.newState, bobSince)
    const theirs = await changes(alice, aliceSince)
    assert.deepEqual([theirs.created, theirs.updated, theirs.destroyed], [[], [], []])
    assert.equal((await alice.node(d)).changed, changedBefore)
  })

  it('CH13 gives a sharee empty lists when only an invisible area changes', async () => {
    const { alice, bob } = await world()
    const shared = await alice.dir('shared')
    await alice.share(shared, bob, READ)
    const since = await bob.state(alice.acc)
    await alice.dir('private')
    const r = await changes(bob, since, {}, alice.acc)
    assert.deepEqual([r.created, r.updated, r.destroyed], [[], [], []])
    assert.notEqual(r.newState, since)
  })

  it('CH14 gives get the state the changes end at when nothing else happened', async () => {
    const { alice } = await world()
    const since = await alice.state()
    await alice.file('a')
    const r = await changes(alice, since)
    assert.equal((await alice.get([])).state, r.newState)
  })
})

describe('FileNode state strings (FILENODE.md §14.12)', () => {
  it('ST01 has the f<number> form', async () => {
    const { alice } = await world()
    assert.match(await alice.state(), /^f(0|[1-9]\d*)$/)
  })

  it('ST02 chains set states to the get states', async () => {
    const { alice } = await world()
    const before = await alice.state()
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'd' } } })
    assert.equal(r.oldState, before)
    assert.equal(r.newState, await alice.state())
  })

  it('ST03 leaves the state alone when every operation fails', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: '' } }, destroy: ['Fnone'] })
    assert.equal(r.newState, r.oldState)
  })

  it('ST04 refuses a stale ifInState and changes nothing', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/set', {
        accountId: alice.acc,
        ifInState: 'f0',
        create: { n: { '@type': 'Directory', parentId: null, name: 'd' } },
      }),
      'stateMismatch',
    )
    assert.equal((await alice.query({ calculateTotal: true })).total, 1)
  })

  it('ST05 applies with the current ifInState', async () => {
    const { alice } = await world()
    const state = await alice.state()
    const r = await alice.set({ ifInState: state, create: { n: { '@type': 'Directory', parentId: null, name: 'd' } } })
    assert.ok(r.created.n)
  })

  it('ST06 moves the state one commit for two operations', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 'a' },
        b: { '@type': 'Directory', parentId: null, name: 'b' },
      },
    })
    assert.equal(BigInt(r.newState.slice(1)) - BigInt(r.oldState.slice(1)), 1n)
  })

  it('ST07 does not mix the FileNode state with the mail states', async () => {
    const { alice } = await world()
    const state = await alice.state()
    const using = [...(await alice.h.jmap.capabilities)]
    const [mail] = await alice.h.call([['Mailbox/changes', { accountId: alice.acc, sinceState: state }, 'c']], {
      using,
    })
    assert.equal(mail?.[1].type, 'cannotCalculateChanges')
    const [reverse] = await alice.h.call([['FileNode/changes', { accountId: alice.acc, sinceState: '3' }, 'c']], {
      using,
    })
    assert.equal(reverse?.[1].type, 'cannotCalculateChanges')
    assert.ok(WRITE)
  })
})

describe('FileNode queryChanges (FILENODE.md §14.10)', () => {
  const sort = [{ property: 'name' }]
  const run = (who: Who, since: string, more: Record<string, unknown> = {}) =>
    who.m('FileNode/queryChanges', { accountId: who.acc, sort, sinceQueryState: since, ...more })

  it('QC01 adds a matching new node at its index', async () => {
    const { alice } = await world()
    await alice.dir('a')
    const since = (await alice.query({ sort })).queryState
    const b = await alice.dir('b')
    const r = await run(alice, since)
    assert.deepEqual([r.removed, r.added.map((a: Json) => a.id)], [[], [b]])
    assert.equal(r.added[0].index, (await alice.query({ sort })).ids.indexOf(b))
  })

  it('QC02 removes and re-adds a renamed node at the new index', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    await alice.dir('m')
    const since = (await alice.query({ sort })).queryState
    await alice.set({ update: { [a]: { name: 'z' } } })
    const r = await run(alice, since)
    assert.deepEqual(r.removed, [a])
    assert.equal(r.added[0].id, a)
    assert.equal(r.added[0].index, (await alice.query({ sort })).ids.indexOf(a))
  })

  it('QC03 removes a destroyed node', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const since = (await alice.query({ sort })).queryState
    await alice.set({ destroy: [a] })
    assert.deepEqual((await run(alice, since)).removed, [a])
  })

  it('QC04 follows a node out of and into a parentId filter', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f', 'x', d)
    const filter = { parentId: d }
    const since = (await alice.query({ filter, sort })).queryState
    await alice.set({ update: { [f]: { parentId: null } } })
    assert.deepEqual((await run(alice, since, { filter })).removed, [f])
    const mid = (await alice.query({ filter, sort })).queryState
    await alice.set({ update: { [f]: { parentId: d } } })
    assert.deepEqual(
      (await run(alice, mid, { filter })).added.map((a: Json) => a.id),
      [f],
    )
  })

  it('QC05 re-adds a node whose size changed under the size sort', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'x')
    await alice.file('g', 'xxxx')
    const bySize = [{ property: 'size' }, { property: 'name' }]
    const since = (await alice.query({ sort: bySize })).queryState
    await alice.set({ update: { [f]: { blobId: await alice.upload('x'.repeat(9)) } } })
    const r = await run(alice, since, { sort: bySize })
    assert.deepEqual([r.removed, r.added.map((a: Json) => a.id)], [[f], [f]])
  })

  it('QC06 moves only the state for a change outside the result set', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const other = await alice.dir('other')
    const filter = { parentId: d }
    const since = (await alice.query({ filter, sort })).queryState
    await alice.dir('x', other)
    const r = await run(alice, since, { filter })
    assert.deepEqual([r.removed, r.added], [[], []])
    assert.notEqual(r.newQueryState, since)
  })

  it('QC07 replays random operations to the same ids a fresh query gives', async () => {
    const { alice } = await world()
    let seed = 7
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const live: string[] = []
    let ids = (await alice.query({ sort })).ids as string[]
    let state = (await alice.query({ sort })).queryState
    for (let step = 0; step < 200; step++) {
      const op = rand(3)
      if (op === 0 || live.length < 2) live.push(await alice.dir(`n${step}-${rand(1000)}`))
      else if (op === 1)
        await alice.set({ update: { [live[rand(live.length)] as string]: { name: `r${step}-${rand(1000)}` } } })
      else {
        const gone = live.splice(rand(live.length), 1)
        await alice.set({ destroy: gone })
      }
      if (step % 10 !== 9) continue
      const r = await run(alice, state)
      const next = ids.filter((id) => !r.removed.includes(id))
      for (const a of r.added) next.splice(a.index, 0, a.id)
      ids = next
      state = r.newQueryState
      assert.deepEqual(ids, (await alice.query({ sort })).ids, `after ${step + 1} steps`)
    }
  })

  it('QC08 cannot follow an unparsable, future or expired state', async () => {
    const { alice, h } = await world()
    for (const since of ['junk', 'f99999'])
      assert.equal(
        await alice.fails('FileNode/queryChanges', { accountId: alice.acc, sinceQueryState: since }),
        'cannotCalculateChanges',
      )
    const old = await alice.state()
    await alice.dir('a')
    await alice.dir('b')
    await h.trimFiles(alice.principal.accountId)
    assert.equal(
      await alice.fails('FileNode/queryChanges', { accountId: alice.acc, sinceQueryState: old }),
      'cannotCalculateChanges',
    )
  })

  it('QC09 says a subtree, depth or tree query cannot be followed', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    for (const more of [{ filter: { ancestorId: d } }, { depth: 1 }, { sort: [{ property: 'tree' }] }]) {
      const q = await alice.query(more)
      assert.equal(q.canCalculateChanges, false, JSON.stringify(more))
      assert.equal(
        await alice.fails('FileNode/queryChanges', { accountId: alice.acc, sinceQueryState: q.queryState, ...more }),
        'cannotCalculateChanges',
      )
    }
  })

  it('QC10 refuses more changes than maxChanges', async () => {
    const { alice } = await world()
    const since = (await alice.query({ sort })).queryState
    await alice.dir('a')
    await alice.dir('b')
    await alice.dir('c')
    assert.equal(
      await alice.fails('FileNode/queryChanges', { accountId: alice.acc, sort, sinceQueryState: since, maxChanges: 2 }),
      'tooManyChanges',
    )
  })

  it('QC11 gives the total when asked', async () => {
    const { alice } = await world()
    const since = (await alice.query({ sort })).queryState
    await alice.dir('a')
    assert.equal((await run(alice, since, { calculateTotal: true })).total, 2)
  })

  it('QC12 ignores upToId', async () => {
    const { alice } = await world()
    const since = (await alice.query({ sort })).queryState
    const a = await alice.dir('a')
    assert.deepEqual(
      (await run(alice, since, { upToId: a })).added.map((x: Json) => x.id),
      [a],
    )
  })

  it('QC13 cannot follow a sharee after the share was revoked, and a fresh query no longer lists the node', async () => {
    const { alice, bob } = await world()
    const d = await alice.dir('d')
    const other = await alice.dir('other')
    await alice.share(d, bob, READ)
    await alice.share(other, bob, READ)
    const q = await bob.query({ sort }, alice.acc)
    await alice.set({ update: { [d]: { [`shareWith/${bob.pid}`]: null } } })
    assert.equal(
      await bob.fails('FileNode/queryChanges', { accountId: alice.acc, sort, sinceQueryState: q.queryState }),
      'cannotCalculateChanges',
    )
    assert.deepEqual((await bob.query({ sort }, alice.acc)).ids, [other])
  })
})
