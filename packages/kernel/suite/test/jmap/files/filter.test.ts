import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MethodError } from '../../../src/jmap/errors.ts'
import { parseFilter, parseQuery, parseSort } from '../../../src/jmap/files/filter.ts'

const id = (x: string) => x
const code = (run: () => unknown) => {
  try {
    run()
  } catch (err) {
    assert.ok(err instanceof MethodError, String(err))
    return err.type
  }
  assert.fail('expected a MethodError')
}

describe('parseFilter', () => {
  it('reads every condition of D22 §3.6.1 with its type', () => {
    const f = parseFilter(
      {
        isTopLevel: true,
        parentId: 'P',
        nodeType: 'File',
        hasAnyRole: false,
        blobId: 'B',
        isExecutable: true,
        createdBefore: '2026-01-01T00:00:00Z',
        accessedAfter: '2026-01-01T00:00:00Z',
        minSize: 0,
        maxSize: 10,
        name: 'a',
        nameMatch: '*.txt',
        mediaType: 'text/plain',
        mediaTypeMatch: 'image/*',
        text: 'rep',
      },
      id,
    )
    assert.deepEqual(f, {
      isTopLevel: true,
      parentId: 'P',
      nodeType: 'file',
      hasAnyRole: false,
      blobId: 'B',
      isExecutable: true,
      createdBefore: Date.parse('2026-01-01T00:00:00Z'),
      accessedAfter: Date.parse('2026-01-01T00:00:00Z'),
      minSize: 0,
      maxSize: 10,
      name: 'a',
      nameMatch: '*.txt',
      mediaType: 'text/plain',
      mediaTypeMatch: 'image/*',
      text: 'rep',
    })
  })

  it('resolves creation ids of earlier calls', () => {
    assert.deepEqual(
      parseFilter({ ancestorId: '#a' }, (x) => (x === '#a' ? 'F1' : x)),
      { ancestorId: 'F1' },
    )
  })

  it('has no body condition and no unknown one', () => {
    assert.equal(
      code(() => parseFilter({ body: 'x' }, id)),
      'unsupportedFilter',
    )
    assert.equal(
      code(() => parseFilter({ colour: 'x' }, id)),
      'unsupportedFilter',
    )
    assert.equal(
      code(() => parseFilter({ operator: 'XOR', conditions: [] }, id)),
      'unsupportedFilter',
    )
  })

  it('refuses a value of the wrong type', () => {
    for (const bad of [
      { isTopLevel: 'yes' },
      { parentId: 5 },
      { minSize: -1 },
      { minSize: 1.5 },
      { createdBefore: 'x' },
      { name: 1 },
    ])
      assert.equal(
        code(() => parseFilter(bad, id)),
        'invalidArguments',
        JSON.stringify(bad),
      )
    assert.equal(
      code(() => parseFilter([], id)),
      'invalidArguments',
    )
    assert.equal(
      code(() => parseFilter({ operator: 'AND', conditions: 'x' }, id)),
      'invalidArguments',
    )
    assert.equal(
      code(() => parseFilter({ operator: 'AND', conditions: [5] }, id)),
      'invalidArguments',
    )
  })

  it('reads operators and treats a node type or role the store lacks as matching nothing', () => {
    const f = parseFilter(
      { operator: 'OR', conditions: [{ nodeType: 'SymLink' }, { role: 'documents' }, { role: 'trash' }] },
      id,
    )
    assert.deepEqual(f, {
      operator: 'OR',
      conditions: [{ operator: 'NOT', conditions: [{}] }, { operator: 'NOT', conditions: [{}] }, { role: 'trash' }],
    })
  })

  it('has no filter for null', () => {
    assert.equal(parseFilter(null, id), null)
    assert.equal(parseFilter(undefined, id), null)
  })
})

describe('parseSort', () => {
  it('reads properties, direction and collation', () => {
    assert.deepEqual(
      parseSort([
        { property: 'name' },
        { property: 'size', isAscending: false },
        { property: 'name', collation: 'i;unicode-casemap' },
      ]),
      [
        { property: 'name', ascending: true },
        { property: 'size', ascending: false },
        { property: 'name', ascending: true, collation: 'unicode' },
      ],
    )
  })

  it('refuses a property the capability does not list, and an unknown collation', () => {
    assert.equal(
      code(() => parseSort([{ property: 'accessed' }])),
      'unsupportedSort',
    )
    assert.equal(
      code(() => parseSort([{ property: 'name', collation: 'i;octet' }])),
      'unsupportedSort',
    )
    assert.equal(
      code(() => parseSort('name')),
      'invalidArguments',
    )
    assert.equal(
      code(() => parseSort([{}])),
      'invalidArguments',
    )
  })
})

describe('parseQuery', () => {
  it('can be followed unless it depends on a subtree, a depth or the tree order', () => {
    assert.equal(parseQuery({ filter: { parentId: 'P' } }, id).canCalculateChanges, true)
    assert.equal(
      parseQuery({ filter: { operator: 'AND', conditions: [{ ancestorId: 'P' }] } }, id).canCalculateChanges,
      false,
    )
    assert.equal(parseQuery({ filter: { descendantId: 'P' } }, id).canCalculateChanges, false)
    assert.equal(parseQuery({ depth: 1 }, id).canCalculateChanges, false)
    assert.equal(parseQuery({ depth: null }, id).canCalculateChanges, true)
    assert.equal(parseQuery({ sort: [{ property: 'tree' }] }, id).canCalculateChanges, false)
  })

  it('takes depth as an UnsignedInt or null', () => {
    assert.equal(parseQuery({ depth: 0 }, id).query.depth, 0)
    for (const bad of [-1, 'x', 1.5])
      assert.equal(
        code(() => parseQuery({ depth: bad }, id)),
        'invalidArguments',
      )
  })
})
