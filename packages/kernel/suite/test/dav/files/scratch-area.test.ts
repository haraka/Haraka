import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import type { FileNodeId } from '#files'
import {
  createScratchArea,
  type ScratchScope,
  SCRATCH_ACCOUNT_BYTES,
  SCRATCH_ACCOUNT_ENTRIES,
  SCRATCH_ENTRY_BYTES,
  SCRATCH_IDLE_MS,
  SCRATCH_TOTAL_BYTES,
  SCRATCH_TOTAL_ENTRIES,
} from '../../../src/dav/files/scratch-area.ts'

const scopeOf = (account: string, parent = 'p1'): ScratchScope => ({
  account: account as AccountId,
  actor: `actor-${account}` as PrincipalId,
  space: account as AccountId,
  parent: parent as FileNodeId,
})
const file = (size: number) => ({ directory: false, bytes: new Uint8Array(size) })
const HOUR = SCRATCH_IDLE_MS

describe('scratch area', () => {
  it('stores bytes under a folded name and finds them again', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['.DS_Store'], { ...file(3), mediaType: 'x/y' }, 1000)
    const found = area.find(a, ['.ds_STORE'], 1000)
    assert.equal(found?.bytes.length, 3)
    assert.equal(found?.path[0], '.DS_Store')
    assert.equal(found?.mediaType, 'x/y')
    assert.equal(area.find(scopeOf('a', 'p2'), ['.DS_Store'], 1000), null, 'another folder')
    assert.equal(area.find(scopeOf('b'), ['.DS_Store'], 1000), null, 'another account')
    assert.deepEqual([area.entries, area.bytes], [1, 3])
  })

  it('separates actors that work in the same space', () => {
    const area = createScratchArea()
    const owner = scopeOf('a')
    const guest = { ...owner, actor: 'guest' as PrincipalId, account: 'g' as AccountId }
    area.put(guest, ['._x'], file(1), 0)
    assert.equal(area.find(owner, ['._x'], 0), null)
    assert.ok(area.find(guest, ['._x'], 0))
  })

  it('keeps created on a replace and moves modified and the etag', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    const first = area.put(a, ['f'], { ...file(1), modified: 5 }, 10)
    const second = area.put(a, ['f'], { directory: false, bytes: new Uint8Array([7, 7]), modified: 9 }, 20)
    assert.equal(second?.created, first?.created)
    assert.equal(second?.modified, 9)
    assert.notEqual(second?.etag, first?.etag)
    assert.deepEqual([area.entries, area.bytes], [1, 2])
  })

  it('keeps the lock of an entry it replaces', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['f'], file(1), 0)
    area.lock(a, ['f'], { token: 'urn:uuid:1', principal: a.actor, owner: null, infinite: false, expiresAt: 100 }, 0)
    assert.equal(area.put(a, ['f'], file(2), 1)?.lock?.token, 'urn:uuid:1')
    assert.equal(area.put(a, ['f'], file(3), 100)?.lock, null)
  })

  it('evicts the least recently used entry of an account over its byte bound', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    const per = SCRATCH_ENTRY_BYTES
    for (let i = 0; i < SCRATCH_ACCOUNT_BYTES / per; i++) area.put(a, [`f${i}`], file(per), i)
    area.find(a, ['f0'], 100)
    area.put(a, ['new'], file(per), 101)
    assert.ok(area.find(a, ['f0'], 102), 'a read keeps the oldest alive')
    assert.equal(area.find(a, ['f1'], 102), null, 'the least recently used is gone')
    assert.ok(area.find(a, ['new'], 102))
    assert.equal(area.bytes, SCRATCH_ACCOUNT_BYTES)
  })

  it('evicts the least recently used entry of an account over its entry bound', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    for (let i = 0; i <= SCRATCH_ACCOUNT_ENTRIES; i++) area.put(a, [`f${i}`], file(0), i)
    assert.equal(area.entries, SCRATCH_ACCOUNT_ENTRIES)
    assert.equal(area.find(a, ['f0'], 1000), null)
    assert.ok(area.find(a, ['f1'], 1000))
    assert.ok(area.find(a, [`f${SCRATCH_ACCOUNT_ENTRIES}`], 1000))
  })

  it('does not let one account evict another below its own bounds', () => {
    const area = createScratchArea()
    const quiet = scopeOf('quiet')
    area.put(quiet, ['keep'], file(1), 0)
    const busy = scopeOf('busy')
    for (let i = 0; i < SCRATCH_ACCOUNT_ENTRIES * 2; i++) area.put(busy, [`f${i}`], file(0), 1 + i)
    assert.ok(area.find(quiet, ['keep'], 10_000))
  })

  it('bounds the entries over all accounts, however many there are', () => {
    const area = createScratchArea()
    const accounts = SCRATCH_TOTAL_ENTRIES / SCRATCH_ACCOUNT_ENTRIES + 4
    let tick = 0
    for (let n = 0; n < accounts; n++)
      for (let i = 0; i < SCRATCH_ACCOUNT_ENTRIES; i++) area.put(scopeOf(`acct${n}`), [`f${i}`], file(0), tick++)
    assert.equal(area.entries, SCRATCH_TOTAL_ENTRIES)
    assert.equal(area.find(scopeOf('acct0'), ['f0'], tick), null, 'the oldest account lost its oldest entries')
    assert.ok(area.find(scopeOf(`acct${accounts - 1}`), [`f${SCRATCH_ACCOUNT_ENTRIES - 1}`], tick))
  })

  it('bounds the bytes over all accounts, however many there are', () => {
    const area = createScratchArea()
    const accounts = SCRATCH_TOTAL_BYTES / SCRATCH_ACCOUNT_BYTES + 3
    let tick = 0
    for (let n = 0; n < accounts; n++)
      for (let i = 0; i < SCRATCH_ACCOUNT_BYTES / SCRATCH_ENTRY_BYTES; i++)
        area.put(scopeOf(`acct${n}`), [`f${i}`], file(SCRATCH_ENTRY_BYTES), tick++)
    assert.equal(area.bytes, SCRATCH_TOTAL_BYTES)
    assert.equal(area.find(scopeOf('acct0'), ['f0'], tick), null)
    assert.ok(area.find(scopeOf(`acct${accounts - 1}`), ['f0'], tick))
  })

  it('expires an entry an hour after its last use', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['idle'], file(1), 0)
    area.put(a, ['used'], file(1), 0)
    assert.ok(area.find(a, ['used'], HOUR - 1))
    assert.ok(area.find(a, ['used'], 2 * HOUR - 2), 'a use restarts the hour')
    assert.equal(area.find(a, ['idle'], 2 * HOUR - 2), null)
    assert.equal(area.entries, 1)
    assert.equal(area.find(a, ['used'], 4 * HOUR), null)
    assert.deepEqual([area.entries, area.bytes], [0, 0])
  })

  it('lists the direct children of a collection and of the folder', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['.Trashes'], { directory: true }, 0)
    area.put(a, ['.Trashes', '501'], { directory: true }, 0)
    area.put(a, ['.Trashes', '501', 'x'], file(1), 0)
    area.put(a, ['.Trashes', 'y'], file(1), 0)
    area.put(a, ['._f'], file(1), 0)
    area.put(scopeOf('a', 'p2'), ['._other'], file(1), 0)
    const names = (path: string[]) =>
      area
        .children(a, path, 0)
        .map((e) => e.path.at(-1))
        .sort()
    assert.deepEqual(names([]), ['.Trashes', '._f'])
    assert.deepEqual(names(['.Trashes']), ['501', 'y'])
    assert.deepEqual(names(['.trashes', '501']), ['x'])
  })

  it('removes a collection with what is below it', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['d'], { directory: true }, 0)
    area.put(a, ['d', 'x'], file(4), 0)
    area.put(a, ['dx'], file(2), 0)
    assert.equal(area.remove(a, ['d'], 0), true)
    assert.equal(area.remove(a, ['d'], 0), false)
    assert.equal(area.find(a, ['d', 'x'], 0), null)
    assert.ok(area.find(a, ['dx'], 0), 'a name that only starts alike stays')
    assert.deepEqual([area.entries, area.bytes], [1, 2])
  })

  it('moves and copies a subtree, replacing the target', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    const b = scopeOf('a', 'p2')
    area.put(a, ['d'], { directory: true }, 0)
    area.put(a, ['d', 'x'], file(4), 0)
    area.put(b, ['t'], file(9), 0)
    area.move({ scope: a, path: ['d'] }, { scope: b, path: ['t'] }, 1, { copy: true, recursive: true })
    assert.equal(area.find(b, ['t'], 1)?.directory, true)
    assert.equal(area.find(b, ['t', 'x'], 1)?.bytes.length, 4)
    assert.ok(area.find(a, ['d', 'x'], 1), 'a copy keeps the source')
    area.move({ scope: a, path: ['d'] }, { scope: a, path: ['e'] }, 2, { copy: false, recursive: true })
    assert.equal(area.find(a, ['d'], 2), null)
    assert.equal(area.find(a, ['d', 'x'], 2), null)
    assert.equal(area.find(a, ['e', 'x'], 2)?.path.join('/'), 'e/x')
    area.move({ scope: a, path: ['e'] }, { scope: a, path: ['flat'] }, 3, { copy: true, recursive: false })
    assert.equal(area.find(a, ['flat', 'x'], 3), null)
    assert.ok(area.find(a, ['flat'], 3))
  })

  it('keeps a lock with its entry and drops it once expired', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['f'], file(1), 0)
    area.lock(a, ['f'], { token: 'urn:uuid:1', principal: a.actor, owner: null, infinite: false, expiresAt: 1000 }, 0)
    assert.equal(area.find(a, ['f'], 999)?.lock?.token, 'urn:uuid:1')
    assert.equal(area.find(a, ['f'], 1000)?.lock, null)
    area.lock(a, ['f'], null, 0)
  })

  it('evicts a collection by use order without taking its children', () => {
    const area = createScratchArea()
    const a = scopeOf('a')
    area.put(a, ['d'], { directory: true }, 0)
    for (let i = 0; i < SCRATCH_ACCOUNT_ENTRIES; i++) area.put(a, [`f${i}`], file(0), 1 + i)
    assert.equal(area.find(a, ['d'], 1000), null)
    assert.equal(area.entries, SCRATCH_ACCOUNT_ENTRIES)
    assert.ok(area.find(a, ['f0'], 1000))
  })
})
