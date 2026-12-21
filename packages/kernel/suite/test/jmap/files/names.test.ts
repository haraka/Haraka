import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FORBIDDEN_NAME_CHARS } from '#files'
import { type Who, world } from './kit.ts'

const tryName = async (alice: Who, name: string, parentId: string | null = null) => {
  const r = await alice.set({ create: { n: { '@type': 'Directory', parentId, name } } })
  return r.created?.n ? 'created' : (r.notCreated.n.type as string)
}

describe('FileNode names (FILENODE.md §14.3)', () => {
  it('N01 refuses an empty name', async () => {
    const { alice } = await world()
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: '' } } })
    assert.deepEqual(r.notCreated.n.properties, ['name'])
  })

  it('N02 refuses ., .. and a slash', async () => {
    const { alice } = await world()
    for (const name of ['.', '..', 'a/b']) assert.equal(await tryName(alice, name), 'invalidProperties', name)
  })

  it('N03 refuses each forbidden character', async () => {
    const { alice } = await world()
    for (const ch of FORBIDDEN_NAME_CHARS) assert.equal(await tryName(alice, `a${ch}b`), 'invalidProperties', ch)
  })

  it('N04 refuses control characters', async () => {
    const { alice } = await world()
    for (const code of [0x00, 0x1f, 0x7f, 0x85, 0x2028])
      assert.equal(await tryName(alice, `a${String.fromCharCode(code)}b`), code === 0x2028 ? 'created' : 'invalidProperties', String(code))
  })

  it('N05 refuses a decomposed name and takes the composed one', async () => {
    const { alice } = await world()
    assert.equal(await tryName(alice, 'e\u0301'), 'invalidProperties')
    assert.equal(await tryName(alice, '\u00e9'), 'created')
  })

  it('N06 allows 255 octets and refuses 256, also as two-byte characters', async () => {
    const { alice } = await world()
    assert.equal(await tryName(alice, 'a'.repeat(255)), 'created')
    assert.equal(await tryName(alice, 'b'.repeat(256)), 'invalidProperties')
    assert.equal(await tryName(alice, '\u00e9'.repeat(128)), 'invalidProperties')
  })

  it('N07 refuses a lone surrogate', async () => {
    const { alice } = await world()
    assert.equal(await tryName(alice, '\ud800'), 'invalidProperties')
  })

  it('N08 refuses U+FEFF and a non-character', async () => {
    const { alice } = await world()
    assert.equal(await tryName(alice, '\ufeffa'), 'invalidProperties')
    assert.equal(await tryName(alice, 'a\uffff'), 'invalidProperties')
  })

  it('N09 refuses a name that differs only in case, naming the first, and keeps the case', async () => {
    const { alice } = await world()
    const first = await alice.dir('Report.TXT')
    const r = await alice.set({ create: { n: { '@type': 'Directory', parentId: null, name: 'report.txt' } } })
    assert.deepEqual([r.notCreated.n.type, r.notCreated.n.existingId], ['alreadyExists', first])
    assert.equal((await alice.node(first)).name, 'Report.TXT')
  })

  it('N10 folds names by Unicode case folding, not compatibility', async () => {
    const { alice } = await world()
    await alice.dir('stra\u00dfe')
    assert.equal(await tryName(alice, 'STRASSE'), 'alreadyExists')
    await alice.dir('file1')
    assert.equal(await tryName(alice, 'file\u2460'), 'created')
  })

  it('N11 allows one name in two parents', async () => {
    const { alice } = await world()
    const a = await alice.dir('a')
    const b = await alice.dir('b')
    assert.equal(await tryName(alice, 'same', a), 'created')
    assert.equal(await tryName(alice, 'same', b), 'created')
  })

  it('N12 allows a leading dot and CON, refuses a trailing dot and space', async () => {
    const { alice } = await world()
    assert.equal(await tryName(alice, '.hidden'), 'created')
    assert.equal(await tryName(alice, 'CON'), 'created')
    assert.equal(await tryName(alice, 'trailing.'), 'invalidProperties')
    assert.equal(await tryName(alice, 'trailing '), 'invalidProperties')
  })

  it('N13 refuses a rename to a bad name and leaves the node alone', async () => {
    const { alice } = await world()
    const id = await alice.dir('ok')
    for (const name of ['', '..', 'a/b', 'a:b', 'e\u0301', 'x'.repeat(256)]) {
      const r = await alice.set({ update: { [id]: { name } } })
      assert.deepEqual(r.notUpdated[id].properties, ['name'], JSON.stringify(name))
    }
    assert.equal((await alice.node(id)).name, 'ok')
  })

  it('N14 accepts a patch to the current name without a change', async () => {
    const { alice } = await world()
    const id = await alice.dir('same')
    const before = await alice.state()
    const r = await alice.set({ update: { [id]: { name: 'same' } } })
    assert.deepEqual(r.updated, { [id]: null })
    assert.equal(r.newState, before)
  })
})
