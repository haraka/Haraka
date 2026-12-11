import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { memoryStore } from '../../../kernel/suite/test/deliver/support/harness.ts'
import { checkName, DEFAULT_SCRIPT_LIMITS, metadataScriptStore, ScriptError } from '../src/index.ts'

const A = 'alice' as AccountId
const code = (c: string) => (e: unknown) => e instanceof ScriptError && e.code === c

describe('metadataScriptStore', () => {
  it('stores, renames, activates and deletes', async () => {
    const s = metadataScriptStore(memoryStore(), { maxScripts: 2, maxScriptBytes: 20 })
    assert.deepEqual(await s.list(A), [])
    const st0 = await s.state(A)
    const one = await s.put(A, 'one', 'keep;')
    assert.equal(one.active, false)
    assert.notEqual(await s.state(A), st0)
    await s.activate(A, one.id)
    await s.activate(A, one.id)
    assert.equal((await s.active(A))?.name, 'one')
    const replaced = await s.put(A, 'one', 'discard;')
    assert.equal(replaced.id, one.id)
    assert.equal(replaced.active, true)
    await s.put(A, 'b', 'keep;')
    await assert.rejects(s.put(A, 'c', 'keep;'), code('QUOTA/MAXSCRIPTS'))
    await assert.rejects(s.checkSpace(A, 'c', 1), code('QUOTA/MAXSCRIPTS'))
    await s.checkSpace(A, 'one', 5)
    await assert.rejects(s.checkSpace(A, 'one', 50), code('QUOTA/MAXSIZE'))
    await assert.rejects(s.put(A, 'one', 'x'.repeat(21)), code('QUOTA/MAXSIZE'))
    await assert.rejects(s.update(A, one.id, { source: 'x'.repeat(21) }), code('QUOTA/MAXSIZE'))
    await assert.rejects(s.rename(A, 'one', 'b'), code('ALREADYEXISTS'))
    await assert.rejects(s.rename(A, 'zzz', 'q'), code('NONEXISTENT'))
    await assert.rejects(s.update(A, 'nope', { name: 'q' }), code('NONEXISTENT'))
    await assert.rejects(s.update(A, one.id, { name: '' }), code('BADNAME'))
    await s.rename(A, 'one', 'first')
    assert.deepEqual(
      (await s.list(A)).map((x) => x.name),
      ['b', 'first'],
    )
    assert.equal((await s.get(A, 'first'))?.source, 'discard;')
    assert.equal(await s.get(A, 'one'), null)
    assert.equal((await s.getById(A, one.id))?.name, 'first')
    await assert.rejects(s.delete(A, one.id), code('ACTIVE'))
    await assert.rejects(s.delete(A, 'nope'), code('NONEXISTENT'))
    await assert.rejects(s.activate(A, 'nope'), code('NONEXISTENT'))
    await s.activate(A, null)
    assert.equal(await s.active(A), null)
    await s.delete(A, one.id)
    assert.deepEqual(
      (await s.list(A)).map((x) => x.name),
      ['b'],
    )
  })
  it('serialises concurrent writes per account', async () => {
    const s = metadataScriptStore(memoryStore())
    await Promise.all(Array.from({ length: 10 }, (_, i) => s.put(A, `s${i}`, 'keep;')))
    assert.equal((await s.list(A)).length, 10)
    const failing = s.put(A, '', 'x').catch(() => 'failed')
    assert.equal(await failing, 'failed')
  })
  it('checks names', () => {
    for (const bad of ['', 'a/b', 'a\u0000', 'a\u2028', '\ud800', 'é'.repeat(300)])
      assert.throws(() => checkName(bad, DEFAULT_SCRIPT_LIMITS), code('BADNAME'), JSON.stringify(bad))
    checkName('My Rules ✓', DEFAULT_SCRIPT_LIMITS)
  })
})
