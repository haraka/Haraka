import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Lru } from '#core/lru'

describe('Lru', () => {
  it('keeps the most recently used entries up to its size, evicting the least recently used', () => {
    const lru = new Lru<string, number>(2)
    lru.set('a', 1)
    lru.set('b', 2)
    assert.equal(lru.get('a'), 1)
    lru.set('c', 3)
    assert.equal(lru.size, 2)
    assert.equal(lru.get('b'), undefined)
    assert.equal(lru.get('a'), 1)
    assert.equal(lru.get('c'), 3)
    lru.set('a', 4)
    lru.set('d', 5)
    assert.equal(lru.get('c'), undefined)
    assert.equal(lru.get('a'), 4)
  })

  it('never keeps a miss: setting null or undefined drops the key', () => {
    const lru = new Lru<string, number | null | undefined>(2)
    lru.set('a', 1)
    lru.set('a', null)
    assert.equal(lru.size, 0)
    lru.set('b', undefined)
    assert.equal(lru.size, 0)
  })

  it('deletes and clears', () => {
    const lru = new Lru<string, number>(3)
    lru.set('a', 1)
    lru.set('b', 2)
    assert.equal(lru.delete('a'), true)
    assert.equal(lru.delete('a'), false)
    lru.clear()
    assert.equal(lru.size, 0)
  })

  it('hands an entry the bound pushes out to `evicted`, and lists the entries least recently used first', () => {
    const gone: [string, number][] = []
    const lru = new Lru<string, number>(2, (value, key) => void gone.push([key, value]))
    lru.set('a', 1)
    lru.set('b', 2)
    lru.get('a')
    lru.set('c', 3)
    assert.deepEqual(gone, [['b', 2]])
    assert.deepEqual([...lru.values()], [1, 3])
    lru.delete('a')
    lru.set('c', 4)
    lru.clear()
    assert.deepEqual(gone, [['b', 2]])
  })

  it('is exported to the suite as haraka/core/lru', async () => {
    assert.equal((await import('haraka/core/lru')).Lru, Lru)
  })
})
