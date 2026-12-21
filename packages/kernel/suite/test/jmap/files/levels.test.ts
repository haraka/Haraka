import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLevels } from '../../../src/jmap/files/levels.ts'

describe('createLevels', () => {
  it('puts a create below another create one level deeper, however the keys are ordered', () => {
    const levels = createLevels(
      new Map([
        ['leaf', 'mid'],
        ['mid', 'top'],
        ['top', null],
        ['other', null],
      ]),
    )
    assert.deepEqual(
      [...levels],
      [
        ['leaf', 2],
        ['mid', 1],
        ['top', 0],
        ['other', 0],
      ],
    )
  })

  it('gives a loop, a self-reference and a missing parent no level', () => {
    const levels = createLevels(
      new Map([
        ['a', 'b'],
        ['b', 'a'],
        ['self', 'self'],
        ['orphan', 'gone'],
        ['child', 'orphan'],
        ['fine', null],
      ]),
    )
    assert.deepEqual(
      ['a', 'b', 'self', 'orphan', 'child', 'fine'].map((k) => levels.get(k)),
      [null, null, null, null, null, 0],
    )
  })
})
