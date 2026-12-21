import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Json } from '../support.ts'
import { WRITE, type Who, world } from './kit.ts'

const dirNode = (name: string, parentId: string | null = null) => ({ '@type': 'Directory', parentId, name })

describe('FileNode malformed input (FILENODE.md §14.19)', () => {
  it('M01 refuses create as a list and an entry as a string', async () => {
    const { alice } = await world()
    for (const create of [[], { a: 'x' }])
      assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, create }), 'invalidArguments')
  })

  it('M02 refuses update as a string and destroy with a number', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, update: { a: 'x' } }), 'invalidArguments')
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, destroy: [1] }), 'invalidArguments')
  })

  it('M03 refuses a missing or non-string accountId', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/get', { ids: [] }), 'invalidArguments')
    assert.equal(await alice.fails('FileNode/get', { accountId: 5, ids: [] }), 'invalidArguments')
  })

  it('M04 refuses an unknown argument', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, frobnicate: true }), 'invalidArguments')
  })

  it('M05 refuses ids that are not a list of strings', async () => {
    const { alice } = await world()
    for (const ids of ['a', [1], {}])
      assert.equal(await alice.fails('FileNode/get', { accountId: alice.acc, ids }), 'invalidArguments')
  })

  it('M06 refuses more than maxObjectsInSet entries', async () => {
    const { alice } = await world()
    const create = Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`n${i}`, dirNode(`d${i}`)]))
    assert.equal(await alice.fails('FileNode/set', { accountId: alice.acc, create }), 'requestTooLarge')
  })

  it('M07 treats __proto__ and constructor as plain creation ids', async () => {
    const { alice } = await world()
    const r = await alice.call([['FileNode/set', { accountId: alice.acc, create: { constructor: dirNode('a') } }, 'c']])
    assert.ok(r[0]?.[1].created.constructor)
    assert.equal(Object.getPrototypeOf({}).polluted, undefined)
    const raw = await alice.h.fetch('/jmap/api', {
      method: 'POST',
      token: alice.token,
      body: `{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:filenode"],"methodCalls":[["FileNode/set",{"accountId":"${alice.acc}","create":{"__proto__":${JSON.stringify(dirNode('p'))}}},"c"]]}`,
    })
    assert.equal(raw.status, 200)
    assert.equal(({} as Json).name, undefined)
  })

  it('M08 refuses patch keys through __proto__ and constructor', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    for (const key of ['__proto__/x', 'constructor/x'])
      assert.equal((await alice.set({ update: { [d]: { [key]: 1 } } })).notUpdated[d].type, 'invalidProperties', key)
    assert.equal(
      (await alice.set({ update: { [d]: { 'shareWith/__proto__/x': 1 } } })).notUpdated[d].type,
      'invalidPatch',
    )
  })

  it('M09 refuses __proto__ as a shareWith key', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const r = await alice.set({ update: { [d]: { 'shareWith/__proto__': { mayRead: true } } } })
    assert.equal(r.notUpdated[d].type, 'invalidProperties')
  })

  it('M10 refuses a #cid parent that does not exist or failed', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { a: dirNode('a', '#nowhere'), b: dirNode('', null), c: dirNode('c', '#b') } })
    for (const k of ['a', 'b', 'c']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
    assert.deepEqual(r.notCreated.a.properties, ['parentId'])
  })

  it('M11 refuses two creates that name each other as parent, without hanging', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { a: dirNode('a', '#b'), b: dirNode('b', '#a') } })
    for (const k of ['a', 'b']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('M12 refuses wrong value types for name, parentId and blobId', async () => {
    const { alice } = await world()
    const r = await alice.set({
      create: {
        a: { '@type': 'Directory', parentId: null, name: 5 },
        b: { '@type': 'Directory', parentId: 5, name: 'b' },
        c: { '@type': 'File', parentId: null, name: 'c', blobId: {} },
      },
    })
    for (const k of ['a', 'b', 'c']) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
  })

  it('M13 refuses a 1 MB name with a small answer', async () => {
    const { alice } = await world()
    const res = await alice.h.fetch('/jmap/api', {
      method: 'POST',
      token: alice.token,
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:filenode'],
        methodCalls: [['FileNode/set', { accountId: alice.acc, create: { a: dirNode('x'.repeat(1_000_000)) } }, 'c']],
      }),
    })
    const text = await res.text()
    assert.ok(text.length < 1000)
    assert.match(text, /invalidProperties/)
  })

  it('M14 refuses a sort that is not a list or lacks a property', async () => {
    const { alice } = await world()
    for (const sort of ['name', [{}], [null]])
      assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, sort }), 'invalidArguments')
  })

  it('M15 refuses a filter that is an array, and operator XOR', async () => {
    const { alice } = await world()
    assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, filter: [] }), 'invalidArguments')
    assert.equal(
      await alice.fails('FileNode/query', { accountId: alice.acc, filter: { operator: 'XOR', conditions: [] } }),
      'unsupportedFilter',
    )
  })

  it('M16 refuses a string position and a negative limit', async () => {
    const { alice } = await world()
    for (const bad of [{ position: '1' }, { limit: -1 }])
      assert.equal(await alice.fails('FileNode/query', { accountId: alice.acc, ...bad }), 'invalidArguments')
  })

  it('M17 answers notFound for a node of another account', async () => {
    const { alice, bob } = await world()
    const f = await alice.file('f')
    const r = await bob.set({ update: { [f]: { name: 'x' } } })
    assert.equal(r.notUpdated[f].type, 'notFound')
  })

  it('M18 refuses a copy without create and an entry without id', async () => {
    const { alice } = await world()
    assert.equal(
      await alice.fails('FileNode/copy', { fromAccountId: alice.acc, accountId: alice.acc }),
      'invalidArguments',
    )
    const r = await alice.m('FileNode/copy', {
      fromAccountId: alice.acc,
      accountId: alice.acc,
      create: { c: { parentId: null } },
    })
    assert.equal(r.notCreated.c.type, 'invalidProperties')
  })

  it('M19 refuses a get of 2000 ids', async () => {
    const { alice } = await world()
    const ids = Array.from({ length: 2000 }, (_, i) => `x${i}`)
    assert.equal(await alice.fails('FileNode/get', { accountId: alice.acc, ids }), 'requestTooLarge')
  })

  it('M20 stays within maxSizeRequest or fails with requestTooLarge for a get of 500 Files with parents', async () => {
    const { alice } = await world({ limits: { maxSizeRequest: 12_000 } })
    const d = await alice.dir('d')
    await alice.fill(d, 100)
    const ids = (await alice.query({ filter: { parentId: d }, limit: 500 })).ids
    const [r] = await alice.call([['FileNode/get', { accountId: alice.acc, ids, fetchParents: true }, 'g']])
    assert.ok(r?.[0] === 'FileNode/get' || r?.[1].type === 'requestTooLarge')
  })
})

describe('FileNode concurrency (FILENODE.md §14.13)', () => {
  const both = <T>(...runs: (() => Promise<T>)[]) => Promise.all(runs.map((r) => r()))

  it('CO01 lets exactly one of two parallel creates of a name win', async () => {
    const { alice } = await world()
    const make = () => alice.set({ create: { n: dirNode('same') } })
    const [a, b] = await both(make, make)
    const made = [a, b].filter((r) => r.created?.n)
    assert.equal(made.length, 1)
    const lost = [a, b].find((r) => r.notCreated?.n)
    assert.deepEqual([lost?.notCreated.n.type, lost?.notCreated.n.existingId], ['alreadyExists', made[0]?.created.n.id])
  })

  it('CO02 lets one of two parallel renames to one name win', async () => {
    const { alice } = await world()
    const x = await alice.dir('x')
    const y = await alice.dir('y')
    const [a, b] = await both(
      () => alice.set({ update: { [x]: { name: 'z' } } }),
      () => alice.set({ update: { [y]: { name: 'z' } } }),
    )
    assert.equal([a, b].filter((r) => r.updated).length, 1)
  })

  it('CO03 never leaves an orphan when a Directory is destroyed while a child is created', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const [destroy, create] = await both(
      () => alice.set({ destroy: [d] }),
      () => alice.set({ create: { n: dirNode('c', d) } }),
    )
    const child = create.created?.n?.id
    if (child) assert.equal(destroy.notDestroyed[d].type, 'nodeHasChildren')
    else assert.equal(create.notCreated.n.type, 'invalidProperties')
    const all = (await alice.query({})).ids as string[]
    for (const n of (await alice.get(all, ['parentId'])).list)
      assert.ok(n.parentId === null || all.includes(n.parentId))
  })

  it('CO04 applies a rename and a move of one node in some order', async () => {
    const { alice } = await world()
    const d = await alice.dir('d')
    const f = await alice.file('f')
    const before = await alice.state()
    await both(
      () => alice.set({ update: { [f]: { name: 'g' } } }),
      () => alice.set({ update: { [f]: { parentId: d } } }),
    )
    const n = await alice.node(f)
    assert.deepEqual([n.name, n.parentId], ['g', d])
    assert.equal(BigInt((await alice.state()).slice(1)) - BigInt(before.slice(1)), 2n)
  })

  it('CO05 lets one of two requests with the same ifInState succeed', async () => {
    const { alice } = await world()
    const state = await alice.state()
    const run = (name: string) =>
      alice.call([['FileNode/set', { accountId: alice.acc, ifInState: state, create: { n: dirNode(name) } }, 'c']])
    const [a, b] = (await both(
      () => run('a'),
      () => run('b'),
    )) as Json[][]
    const ok = [a, b].filter((r) => r?.[0]?.[0] === 'FileNode/set')
    assert.equal(ok.length, 1)
    assert.equal([a, b].find((r) => r?.[0]?.[0] === 'error')?.[0]?.[1].type, 'stateMismatch')
  })

  it('CO06 lets one of two PUTs with the same If-Match succeed', async () => {
    const { alice } = await world()
    const f = await alice.file('f', 'old')
    const tag = (await alice.node(f)).blobId
    const put = (body: string) =>
      alice.h.fetch(`/jmap/files/write/${f}`, {
        method: 'PUT',
        token: alice.token,
        headers: { 'if-match': `"${tag}"` },
        body,
      })
    const results = await both(
      () => put('one'),
      () => put('two'),
    )
    assert.deepEqual(results.map((r) => r.status).toSorted(), [200, 412])
  })

  it('CO07 lets one of two parallel moves that would make a cycle succeed', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b')
    const [x, y] = await both(
      () => alice.set({ update: { [a]: { parentId: b } } }),
      () => alice.set({ update: { [b]: { parentId: a } } }),
    )
    assert.equal([x, y].filter((r) => r.updated).length, 1)
    assert.equal(
      [x, y].find((r) => r.notUpdated)?.notUpdated[a]?.type ?? [x, y].find((r) => r.notUpdated)?.notUpdated[b]?.type,
      'invalidProperties',
    )
  })

  it('CO08 lets a set reference a blob as soon as its upload answered', async () => {
    const { alice } = await world()
    const results = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const blobId = await alice.upload(`bytes ${i}`)
        return alice.set({ create: { n: { '@type': 'File', parentId: null, name: `f${i}`, blobId } } })
      }),
    )
    for (const r of results) assert.ok(r.created.n, JSON.stringify(r))
  })

  it('CO09 keeps the tree valid under 200 random operations from 4 sessions', async () => {
    const { alice } = await world()
    let seed = 11
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const dirs: string[] = [await alice.dir('root-a'), await alice.dir('root-b')]
    const session = async (id: number) => {
      for (let i = 0; i < 50; i++) {
        const target = dirs[rand(dirs.length)] as string
        const op = rand(4)
        if (op === 0) {
          const r = await alice.set({ create: { n: dirNode(`s${id}-${i}`, target) } })
          if (r.created?.n) dirs.push(r.created.n.id)
        } else if (op === 1) await alice.set({ update: { [target]: { parentId: dirs[rand(dirs.length)] as string } } })
        else if (op === 2) await alice.set({ update: { [target]: { name: `r${id}-${i}` } } })
        else await alice.set({ destroy: [target], onDestroyRemoveChildren: true })
      }
    }
    await Promise.all([1, 2, 3, 4].map(session))
    const all = (await alice.query({ limit: 500 })).ids as string[]
    const nodes = (await alice.get(all, ['parentId', 'name'])).list as Json[]
    const seen = new Set<string>()
    for (const n of nodes) {
      const key = `${n.parentId}/${n.name.toLowerCase()}`
      assert.equal(seen.has(key), false, key)
      seen.add(key)
      for (let at = n, hops = 0; at.parentId !== null; hops++) {
        assert.ok(hops < 40, 'cycle')
        at = nodes.find((p) => p.id === at.parentId) ?? { parentId: null }
      }
    }
    assert.ok(WRITE as unknown as Who | object)
  })
})
