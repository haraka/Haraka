import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Point, SwipeGesture, type Update } from '../../src/webmail/swipe.ts'

const WIDTH = 393
const HEIGHT = 852

/** A small seeded generator (mulberry32): every run draws the same people. */
function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const between = (r: () => number, lo: number, hi: number): number => lo + (hi - lo) * r()

/** A hand's wobble: slow drifts of up to `amp` px on each axis, with a little tremor on top. */
function wobbler(r: () => number, amp: number): () => (t: number) => number {
  return () => {
    const parts = Array.from({ length: 2 }, () => ({
      f: between(r, 1.5, 4) / 1000,
      phase: between(r, 0, 2 * Math.PI),
    }))
    const tremor = between(r, 0.5, 1.5)
    return (t) => {
      const drift = parts.reduce((sum, p) => sum + Math.sin(2 * Math.PI * p.f * t + p.phase), 0) / 2
      return Math.max(-amp, Math.min(amp, amp * 0.85 * drift + (r() - 0.5) * 2 * tremor))
    }
  }
}

interface Finger {
  readonly from: Point
  readonly path: readonly Point[]
  readonly dx: number
  readonly speed: number
}

/**
 * A finger moving by (dx, dy) at `speed` px/ms along its path, in 8-20 uneven moves, with a wobble of up to
 * `wobble` px on both axes.
 */
function finger(r: () => number, dx: number, dy: number, speed: number, wobble: number): Finger {
  const from = {
    x: between(r, 10, WIDTH - 10 - Math.max(0, dx)),
    y: between(r, 120, HEIGHT - 120 - Math.abs(dy)),
    t: 0,
  }
  const length = Math.hypot(dx, dy)
  const moves = Math.round(between(r, 8, 20))
  const wx = wobbler(r, wobble)()
  const wy = wobbler(r, wobble)()
  const cuts = Array.from({ length: moves }, () => between(r, 0.6, 1.4))
  const total = cuts.reduce((a, b) => a + b, 0)
  let done = 0
  const path = cuts.map((c, i) => {
    done += c
    const f = done / total
    const t = (length / speed) * f
    const last = i === moves - 1
    return { x: from.x + dx * f + (last ? 0 : wx(t)), y: from.y + dy * f + (last ? 0 : wy(t)), t }
  })
  return { from, path, dx, speed }
}

function play(f: Finger): Update[] {
  const g = new SwipeGesture()
  g.start({
    ...f.from,
    width: WIDTH,
    fingers: 1,
    allowed: { left: false, right: true },
    scrolls: { left: false, right: false },
    field: false,
    selecting: false,
  })
  const out: Update[] = []
  for (const p of f.path) {
    const u = g.move(p)
    if (u !== null) out.push(u)
  }
  const end = g.end(f.path.at(-1) ?? f.from)
  if (end !== null) out.push(end)
  return out
}

const COMMIT_DX = 0.3 * WIDTH
/** Faster than the flick threshold with room for the wobble's own speed. */
const SURE_FLICK = 0.6

function swipes(count: number, seed: number): Finger[] {
  const r = rng(seed)
  return Array.from({ length: count }, () => {
    const dx = between(r, 70, 250)
    return finger(r, dx, between(r, -10, 10), between(r, 0.2, 1.5), 8)
  })
}

test('200 human-like right swipes: every one that is a swipe by the commit rule commits', () => {
  const all = swipes(200, 20260101)
  // a slow drag under 30% of the width is a cancel by design: it is counted, not hidden
  const deliberate = all.filter((f) => f.dx >= COMMIT_DX || f.speed >= SURE_FLICK)
  const missed = deliberate.filter((f) => {
    const end = play(f).at(-1)
    return !(end?.kind === 'release' && end.commit)
  })
  assert.deepEqual(missed, [])
  assert.ok(deliberate.length > 150, `only ${deliberate.length} of 200 swipes were deliberate`)
  const drift = all.filter((f) => !deliberate.includes(f))
  for (const f of drift) assert.equal(play(f).at(-1)?.kind, 'release', 'a slow short drag still ends as a release')
})

test('every swipe locks sideways and moves the drawer before it ends', () => {
  for (const f of swipes(200, 7)) {
    const updates = play(f)
    assert.equal(updates.filter((u) => u.kind === 'drag' && u.first).length, 1)
    assert.equal(updates.at(-1)?.kind, 'release')
  }
})

test('200 vertical scrolls drifting sideways up to 25 degrees never trigger', () => {
  const r = rng(99)
  const scrolls = Array.from({ length: 200 }, () => {
    const dy = between(r, 120, 500) * (r() < 0.5 ? -1 : 1)
    const drift = Math.tan((between(r, -25, 25) * Math.PI) / 180)
    return finger(r, Math.abs(dy) * drift, dy, between(r, 0.2, 2.5), 8)
  })
  const triggered = scrolls.filter((f) => play(f).some((u) => u.kind === 'drag' || u.kind === 'release'))
  assert.deepEqual(triggered, [])
})
