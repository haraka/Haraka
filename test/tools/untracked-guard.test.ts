import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runClean, untracked } from '../../tools/untracked-guard.ts'

test('fails a passing run that leaves new untracked files, and keeps a failing exit code', async () => {
  const lists = [new Set(['old.txt']), new Set(['old.txt', 'store/x.sqlite'])]
  const r = await runClean(
    'x',
    [],
    async () => 0,
    () => lists.shift() as Set<string>,
  )
  assert.deepEqual(r, { code: 1, left: ['store/x.sqlite'] })
  const same = new Set(['old.txt'])
  assert.deepEqual(
    await runClean(
      'x',
      [],
      async () => 0,
      () => same,
    ),
    { code: 0, left: [] },
  )
  assert.deepEqual(
    await runClean(
      'x',
      [],
      async () => 3,
      () => same,
    ),
    { code: 3, left: [] },
  )
})

test('lists untracked files of this checkout', () => {
  assert.ok(untracked() instanceof Set)
})
