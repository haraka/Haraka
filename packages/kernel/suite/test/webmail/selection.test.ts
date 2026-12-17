import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NO_SELECTION, select, type Selection } from '../../src/webmail/selection.ts'

const order = ['a', 'b', 'c', 'd', 'e', 'f']
const run = (...steps: [Parameters<typeof select>[1], string][]): Selection<string> =>
  steps.reduce<Selection<string>>((s, [how, id]) => select(s, how, id, order), NO_SELECTION)
const picked = (s: Selection<string>) => [...s.selected].sort()

test('a click clears the selection and anchors there; a Shift-click selects from it, inclusive', () => {
  const s = run(['toggle', 'e'], ['click', 'b'])
  assert.deepEqual(picked(s), [])
  assert.equal(s.anchor, 'b')
  assert.deepEqual(picked(select(s, 'range', 'd', order)), ['b', 'c', 'd'])
})

test('a range runs in either direction, in the order given', () => {
  assert.deepEqual(picked(run(['click', 'e'], ['range', 'b'])), ['b', 'c', 'd', 'e'])
  const reordered = ['f', 'e', 'd', 'c', 'b', 'a']
  assert.deepEqual(picked(select(run(['click', 'a']), 'range', 'd', reordered)), ['a', 'b', 'c', 'd'])
  assert.deepEqual(picked(select(run(['click', 'f']), 'range', 'd', reordered)), ['d', 'e', 'f'])
})

test('a second Shift-click moves the range end and keeps the anchor', () => {
  const s = run(['click', 'c'], ['range', 'f'], ['range', 'a'])
  assert.deepEqual(picked(s), ['a', 'b', 'c'])
  assert.equal(s.anchor, 'c')
  assert.deepEqual(picked(select(s, 'range', 'c', order)), ['c'])
})

test('a toggle keeps the rest, sets the anchor, and a range then adds to what was there', () => {
  const s = run(['toggle', 'a'], ['toggle', 'd'])
  assert.deepEqual(picked(s), ['a', 'd'])
  assert.equal(s.anchor, 'd')
  assert.deepEqual(picked(select(s, 'range', 'f', order)), ['a', 'd', 'e', 'f'])
  assert.deepEqual(picked(run(['toggle', 'a'], ['toggle', 'd'], ['range', 'f'], ['range', 'c'])), ['a', 'c', 'd'])
  const off = run(['toggle', 'a'], ['toggle', 'b'], ['toggle', 'b'])
  assert.deepEqual(picked(off), ['a'])
  assert.equal(off.anchor, 'b')
  assert.deepEqual(picked(select(off, 'range', 'c', order)), ['a', 'b', 'c'])
})

test('add selects without toggling off and anchors there', () => {
  const s = run(['toggle', 'b'], ['add', 'b'])
  assert.deepEqual(picked(s), ['b'])
  const e = select(s, 'add', 'e', order)
  assert.deepEqual(picked(e), ['b', 'e'])
  assert.deepEqual(picked(select(e, 'range', 'f', order)), ['b', 'e', 'f'])
})

test('a range skips the rows not loaded between the ends', () => {
  const paged = ['a', undefined, undefined, 'd', 'e']
  assert.deepEqual(picked(select(select(NO_SELECTION, 'click', 'a', paged), 'range', 'e', paged)), ['a', 'd', 'e'])
})

test('with no anchor, or one or a target outside the list, a range selects the target and anchors there', () => {
  assert.deepEqual(picked(run(['range', 'c'])), ['c'])
  assert.equal(run(['range', 'c']).anchor, 'c')
  const gone = select(run(['toggle', 'a'], ['click', 'zz']), 'range', 'c', order)
  assert.deepEqual(picked(gone), ['c'])
  assert.deepEqual(picked(run(['toggle', 'a'], ['range', 'zz'])), ['a', 'zz'])
})
