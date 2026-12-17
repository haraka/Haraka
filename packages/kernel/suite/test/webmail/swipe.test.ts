import assert from 'node:assert/strict'
import { test } from 'node:test'
import { opensFolders } from '../../src/webmail/swipe.ts'

const free = { scrollsLeft: false, selecting: false }

test('a right swipe opens the folders once it is far enough and mostly sideways', () => {
  assert.equal(opensFolders({ ...free, dx: 61, dy: 0 }), true)
  assert.equal(opensFolders({ ...free, dx: 200, dy: -99 }), true)
  assert.equal(opensFolders({ ...free, dx: 60, dy: 0 }), false)
  assert.equal(opensFolders({ ...free, dx: 200, dy: 100 }), false)
  assert.equal(opensFolders({ ...free, dx: 200, dy: -100 }), false)
})

test('a left swipe, a tap and a vertical scroll do nothing', () => {
  assert.equal(opensFolders({ ...free, dx: -200, dy: 0 }), false)
  assert.equal(opensFolders({ ...free, dx: 0, dy: 0 }), false)
  assert.equal(opensFolders({ ...free, dx: 10, dy: 300 }), false)
})

test('the page keeps a swipe that scrolls a wide message back, or that selects text', () => {
  assert.equal(opensFolders({ dx: 200, dy: 0, scrollsLeft: true, selecting: false }), false)
  assert.equal(opensFolders({ dx: 200, dy: 0, scrollsLeft: false, selecting: true }), false)
})
