import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  commits,
  type Direction,
  type Point,
  SwipeGesture,
  type SwipeStart,
  settleMs,
  swipeActions,
  type Update,
} from '../../src/webmail/swipe.ts'

const WIDTH = 393
const open = { width: WIDTH, fingers: 1, field: false, selecting: false }
const everywhere = { left: true, right: true }
const nowhere = { left: false, right: false }

const begin = (at: Point, over: Partial<SwipeStart> = {}): SwipeStart => ({
  ...open,
  ...at,
  allowed: everywhere,
  scrolls: nowhere,
  ...over,
})

/** A straight path from `a` to `b` in `steps` equal moves taking `ms`. */
function line(a: Point, b: Point, steps: number): Point[] {
  return Array.from({ length: steps }, (_, i) => {
    const f = (i + 1) / steps
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, t: a.t + (b.t - a.t) * f }
  })
}

/** Feeds a finger path through a gesture; the updates in order, ending with the release. */
function run(from: Point, path: readonly Point[], over: Partial<SwipeStart> = {}): Update[] {
  const g = new SwipeGesture()
  g.start(begin(from, over))
  const out: Update[] = []
  for (const p of path) {
    const u = g.move(p)
    if (u !== null) out.push(u)
  }
  const last = path.at(-1) ?? from
  const end = g.end(last)
  if (end !== null) out.push(end)
  return out
}

const final = (updates: readonly Update[]): Update => updates.at(-1) as Update
const committed = (updates: readonly Update[], direction: Direction): boolean => {
  const u = final(updates)
  return u.kind === 'release' && u.direction === direction && u.commit
}
const from: Point = { x: 100, y: 400, t: 0 }

test('a clean right swipe locks sideways on its first stretch, follows the finger and commits', () => {
  const updates = run(from, line(from, { x: 260, y: 408, t: 160 }, 12))
  const drags = updates.filter((u) => u.kind === 'drag')
  assert.equal(drags[0]?.kind === 'drag' && drags[0].first, true)
  assert.equal(drags.filter((u) => u.kind === 'drag' && u.first).length, 1)
  const last = drags.at(-1)
  assert.equal(last?.kind === 'drag' && Math.round(last.dx), 160)
  assert.equal(committed(updates, 'right'), true)
})

test('a slow drag far enough commits; a short slow drag snaps back', () => {
  assert.equal(committed(run(from, line(from, { x: 240, y: 405, t: 2000 }, 60)), 'right'), true)
  const short = run(from, line(from, { x: 180, y: 405, t: 1500 }, 60))
  assert.deepEqual(
    [final(short).kind, final(short).kind === 'release' && (final(short) as { commit: boolean }).commit],
    ['release', false],
  )
})

test('a short fast flick commits; a twitch under 40 px does not', () => {
  assert.equal(committed(run(from, line(from, { x: 170, y: 402, t: 70 }, 6)), 'right'), true)
  assert.equal(committed(run(from, line(from, { x: 130, y: 402, t: 30 }, 4)), 'right'), false)
})

test('the speed that counts is the last 80 ms: a flick that stops dead before release is a slow drag', () => {
  const fast = line(from, { x: 170, y: 400, t: 70 }, 6)
  const rest = { x: 170, y: 400, t: 600 }
  assert.equal(committed(run(from, [...fast, rest]), 'right'), false)
})

test('a wobbling finger still locks sideways', () => {
  let ok = 0
  for (let seed = 0; seed < 50; seed++) {
    const wobble = (i: number, axis: number): number => 6 * Math.sin(seed * 7.3 + i * 2.1 + axis * 1.7)
    const path = line(from, { x: 250, y: 400, t: 200 }, 16).map((p, i) => ({
      ...p,
      x: p.x + wobble(i, 0),
      y: p.y + wobble(i, 1),
    }))
    if (committed(run(from, path), 'right')) ok++
  }
  assert.equal(ok, 50)
})

test('a path that starts diagonal and turns vertical is the page scrolling', () => {
  const path = [
    ...line(from, { x: 112, y: 412, t: 40 }, 3),
    ...line({ x: 112, y: 412, t: 40 }, { x: 125, y: 640, t: 300 }, 20),
  ]
  const updates = run(from, path)
  assert.deepEqual(updates, [{ kind: 'ignored', reason: 'vertical scroll' }])
})

test('a vertical scroll that drifts sideways never starts a drag, however far it goes', () => {
  const updates = run(from, line(from, { x: 220, y: 700, t: 400 }, 30))
  assert.deepEqual(updates, [{ kind: 'ignored', reason: 'vertical scroll' }])
})

test('a locked swipe that wanders down the screen still ends by its distance', () => {
  const g = new SwipeGesture()
  g.start(begin(from))
  for (const p of line(from, { x: 190, y: 405, t: 80 }, 8)) g.move(p)
  for (const p of line({ x: 190, y: 405, t: 80 }, { x: 110, y: 700, t: 400 }, 8)) g.move(p)
  const end = g.end({ x: 110, y: 700, t: 400 })
  assert.equal(end?.kind === 'release' && end.commit, false)
})

test('two fingers: at the start nothing is tracked; a second finger mid-swipe aborts', () => {
  assert.deepEqual(run(from, line(from, { x: 300, y: 400, t: 100 }, 8), { fingers: 2 }), [
    { kind: 'ignored', reason: 'two fingers' },
  ])
  const g = new SwipeGesture()
  g.start(begin(from))
  for (const p of line(from, { x: 180, y: 400, t: 60 }, 6)) g.move(p)
  assert.deepEqual(g.extraFinger(), { kind: 'abort', direction: 'right', reason: 'second finger' })
  assert.equal(g.move({ x: 300, y: 400, t: 100 }), null)
  assert.deepEqual(g.end({ x: 300, y: 400, t: 120 }), { kind: 'ignored', reason: 'two fingers' })
})

test('a wide table scrolled sideways keeps a swipe in the direction it scrolls', () => {
  const path = line(from, { x: 280, y: 400, t: 150 }, 10)
  const scrolled = run(from, path, { scrolls: { left: false, right: true } })
  assert.deepEqual(scrolled, [{ kind: 'ignored', reason: 'scrolls sideways' }])
  assert.equal(committed(run(from, path, { scrolls: { left: true, right: false } }), 'right'), true)
  const left = line(from, { x: -60, y: 400, t: 150 }, 10)
  assert.deepEqual(run(from, left, { scrolls: { left: true, right: false } }), [
    { kind: 'ignored', reason: 'scrolls sideways' },
  ])
})

test('a swipe that starts in a text field or over selected text is the editor', () => {
  const path = line(from, { x: 280, y: 400, t: 150 }, 10)
  assert.deepEqual(run(from, path, { field: true }), [{ kind: 'ignored', reason: 'text field' }])
  assert.deepEqual(run(from, path, { selecting: true }), [{ kind: 'ignored', reason: 'selecting text' }])
})

test('a screen that has nothing for a direction ignores it', () => {
  const left = line(from, { x: -60, y: 400, t: 150 }, 10)
  const only = { allowed: { left: false, right: true } }
  assert.deepEqual(run(from, left, only), [{ kind: 'ignored', reason: 'nothing to do that way' }])
  assert.equal(committed(run(from, left, { allowed: { left: true, right: false } }), 'left'), true)
})

test('touchcancel mid-swipe aborts at once, and the touchend that never comes changes nothing', () => {
  const g = new SwipeGesture()
  g.start(begin(from))
  for (const p of line(from, { x: 200, y: 400, t: 80 }, 6)) g.move(p)
  assert.deepEqual(g.cancel(), { kind: 'abort', direction: 'right', reason: 'cancelled' })
  assert.equal(g.active, false)
  assert.equal(g.end({ x: 300, y: 400, t: 120 }), null)
  assert.equal(g.cancel(), null)
})

test('a tap ends as ignored, and every gesture ends exactly once', () => {
  assert.deepEqual(run(from, [{ ...from, t: 90 }]), [{ kind: 'ignored', reason: 'tap' }])
  for (const path of [
    line(from, { x: 260, y: 400, t: 150 }, 10),
    line(from, { x: 100, y: 600, t: 150 }, 10),
    line(from, { x: 160, y: 400, t: 150 }, 10),
  ])
    assert.equal(run(from, path).filter((u) => u.kind !== 'drag').length, 1)
})

test('a finger that returns before release cancels: the swipe is the distance it ends at', () => {
  const out = line(from, { x: 300, y: 400, t: 200 }, 10)
  const back = line({ x: 300, y: 400, t: 200 }, { x: 110, y: 400, t: 1000 }, 20)
  assert.equal(committed(run(from, [...out, ...back]), 'right'), false)
})

test('commit: 30% of the width, or a flick of 0.4 px/ms with 40 px behind it', () => {
  const need = 0.3 * WIDTH
  assert.equal(commits(need - 1, 0, WIDTH), false)
  assert.equal(commits(need, 0, WIDTH), true)
  assert.equal(commits(80, 0.39, WIDTH), false)
  assert.equal(commits(80, 0.4, WIDTH), true)
  assert.equal(commits(39, 2, WIDTH), false)
  assert.equal(commits(40, 2, WIDTH), true)
})

test('reduced motion settles at once; otherwise within 150 to 220 ms', () => {
  assert.equal(settleMs(true), 0)
  assert.ok(settleMs(false) >= 150 && settleMs(false) <= 220)
})

test('what a swipe does on each phone screen', () => {
  const list = { drawer: false, composing: false, detail: false }
  assert.deepEqual(swipeActions(list), { left: null, right: 'open folders' })
  assert.deepEqual(swipeActions({ ...list, detail: true }), { left: null, right: 'back' })
  assert.deepEqual(swipeActions({ ...list, drawer: true }), { left: 'close folders', right: null })
  assert.deepEqual(swipeActions({ ...list, drawer: true, detail: true }), { left: 'close folders', right: null })
  assert.deepEqual(swipeActions({ ...list, composing: true }), { left: null, right: null })
  assert.deepEqual(swipeActions({ ...list, composing: true, drawer: true }), { left: 'close folders', right: null })
})

test('the first sample may lean either way: a scroll that starts sideways stays the page’s, a swipe that starts steep still locks', () => {
  const at = (path: readonly (readonly [number, number, number])[]) =>
    path.map(([x, y, t]) => ({ x: from.x + x, y: from.y + y, t }))
  const scroll = at([
    [10, 3, 20],
    [12, 16, 51],
    [12, 27, 71],
    [14, 61, 130],
    [17, 76, 154],
  ])
  assert.deepEqual(run(from, scroll), [{ kind: 'ignored', reason: 'vertical scroll' }])
  const swipe = at([
    [9, 8, 10],
    [18, 6, 25],
    [40, 5, 40],
    [90, 2, 70],
    [160, 0, 100],
  ])
  assert.equal(committed(run(from, swipe), 'right'), true)
})
