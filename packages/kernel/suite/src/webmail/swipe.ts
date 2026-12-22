export type Direction = 'left' | 'right'

/** A finger position in CSS pixels and `DOMHighResTimeStamp` milliseconds. */
export interface Point {
  readonly x: number
  readonly y: number
  readonly t: number
}

/** What the page knows when the first finger lands. */
export interface SwipeStart extends Point {
  /** The screen's width: the distance that commits is a share of it. */
  readonly width: number
  readonly fingers: number
  /** The screen has something to do on a swipe in this direction. */
  readonly allowed: Readonly<Record<Direction, boolean>>
  /** The finger landed in a text field, a slider or the rich editor. */
  readonly field: boolean
  /** Text is selected: the finger is moving a selection handle. */
  readonly selecting: boolean
  /** Something under the finger scrolls sideways in this direction: a swipe that way is its own. */
  readonly scrolls: Readonly<Record<Direction, boolean>>
}

export type IgnoreReason =
  | 'two fingers'
  | 'text field'
  | 'selecting text'
  | 'scrolls sideways'
  | 'vertical scroll'
  | 'nothing to do that way'
  | 'tap'
  | 'cancelled'

export type AbortReason = 'cancelled' | 'second finger'

/** What a gesture tells the page; each gesture ends in exactly one `release`, `abort` or `ignored`. */
export type Update =
  /** The finger moves a locked horizontal gesture; `dx` is its travel along `direction`, never negative. */
  | { readonly kind: 'drag'; readonly direction: Direction; readonly dx: number; readonly first: boolean }
  | {
      readonly kind: 'release'
      readonly direction: Direction
      readonly commit: boolean
      readonly dx: number
      readonly velocity: number
    }
  | { readonly kind: 'abort'; readonly direction: Direction; readonly reason: AbortReason }
  | { readonly kind: 'ignored'; readonly reason: IgnoreReason }

/**
 * A finger wobbles by several pixels, so the first stretch decides in steps: from 10 px a path that is clearly
 * sideways (|dx| > 5|dy|) locks and one that is clearly vertical (|dy| > 2|dx|) is the page's; from 16 px
 * |dx| > 1.5|dy| locks sideways; from 24 px anything else is the page's.
 */
const LOCK_PX = 10
const READ_PX = 16
const DECIDE_PX = 24
const CLEAR_SIDEWAYS = 5
const SIDEWAYS = 1.5
const VERTICAL = 2
const COMMIT_SHARE = 0.3
const FLICK_VELOCITY = 0.4
const FLICK_WINDOW_MS = 80
const FLICK_MIN_DX = 40
const SETTLE_MS = 180

export type SwipeAction = 'back' | 'open folders' | 'close folders'

/** What a phone screen does for each direction; the rest of the swipes belong to the page. */
export function swipeActions(screen: {
  /** The folders drawer is open. */
  readonly drawer: boolean
  /** The compose pane is up: typing and selection own the touch. */
  readonly composing: boolean
  /** A message, contact or file is open over its list. */
  readonly detail: boolean
}): Readonly<Record<Direction, SwipeAction | null>> {
  if (screen.drawer) return { left: 'close folders', right: null }
  if (screen.composing) return { left: null, right: null }
  return { left: null, right: screen.detail ? 'back' : 'open folders' }
}

/** Where the gesture ends up: the release's travel and the speed of its last moments, in px/ms. */
export function commits(dx: number, velocity: number, width: number): boolean {
  return dx >= COMMIT_SHARE * width || (velocity >= FLICK_VELOCITY && dx >= FLICK_MIN_DX)
}

/** How long the UI takes to reach the state a release chose; none for people who ask for less motion. */
export function settleMs(reducedMotion: boolean): number {
  return reducedMotion ? 0 : SETTLE_MS
}

type State =
  | { readonly phase: 'idle' }
  | { readonly phase: 'ignored'; readonly reason: IgnoreReason }
  | { readonly phase: 'tracking'; readonly start: SwipeStart; readonly trail: Point[] }
  | { readonly phase: 'vertical' }
  | { readonly phase: 'locked'; readonly start: SwipeStart; readonly direction: Direction; readonly trail: Point[] }

const travel = (from: Point, to: Point, direction: Direction): number =>
  Math.max(0, direction === 'right' ? to.x - from.x : from.x - to.x)

/**
 * One finger's horizontal swipe, from touchstart to touchend: tracking, a lock to sideways or vertical from the first
 * stretch of the path, then commit or cancel on release. Fed by the DOM binding, it reads no clock and no DOM.
 */
export class SwipeGesture {
  #state: State = { phase: 'idle' }

  get active(): boolean {
    return this.#state.phase !== 'idle'
  }

  start(s: SwipeStart): void {
    const reason: IgnoreReason | null =
      s.fingers > 1 ? 'two fingers' : s.field ? 'text field' : s.selecting ? 'selecting text' : null
    this.#state = reason === null ? { phase: 'tracking', start: s, trail: [s] } : { phase: 'ignored', reason }
  }

  move(p: Point): Update | null {
    const s = this.#state
    if (s.phase === 'tracking') return this.#read(s, p)
    if (s.phase !== 'locked') return null
    s.trail.push(p)
    while (s.trail.length > 2 && p.t - (s.trail[1] as Point).t > FLICK_WINDOW_MS) s.trail.shift()
    return { kind: 'drag', direction: s.direction, dx: travel(s.start, p, s.direction), first: false }
  }

  end(p: Point): Update | null {
    const s = this.#state
    this.#state = { phase: 'idle' }
    if (s.phase === 'ignored') return { kind: 'ignored', reason: s.reason }
    if (s.phase === 'vertical') return { kind: 'ignored', reason: 'vertical scroll' }
    if (s.phase === 'tracking') return { kind: 'ignored', reason: 'tap' }
    if (s.phase !== 'locked') return null
    const dx = travel(s.start, p, s.direction)
    const velocity = this.#velocity(s, p)
    return { kind: 'release', direction: s.direction, commit: commits(dx, velocity, s.start.width), dx, velocity }
  }

  /** A second finger lands: a pinch, not a swipe. */
  extraFinger(): Update | null {
    const s = this.#state
    if (s.phase === 'idle' || s.phase === 'ignored') return null
    this.#state = { phase: 'ignored', reason: 'two fingers' }
    return s.phase === 'locked' ? { kind: 'abort', direction: s.direction, reason: 'second finger' } : null
  }

  /** The browser took the touch, or the page went away. */
  cancel(): Update | null {
    const s = this.#state
    this.#state = { phase: 'idle' }
    if (s.phase === 'idle') return null
    return s.phase === 'locked'
      ? { kind: 'abort', direction: s.direction, reason: 'cancelled' }
      : { kind: 'ignored', reason: 'cancelled' }
  }

  #read(s: Extract<State, { phase: 'tracking' }>, p: Point): Update | null {
    const dx = p.x - s.start.x
    const dy = p.y - s.start.y
    const dist = Math.hypot(dx, dy)
    if (dist < LOCK_PX) return null
    const [ax, ay] = [Math.abs(dx), Math.abs(dy)]
    const clearlySideways = ax > CLEAR_SIDEWAYS * ay
    const sideways = dist >= READ_PX && ax > SIDEWAYS * ay
    if (!clearlySideways && !sideways) {
      if (ay > VERTICAL * ax || dist >= DECIDE_PX) this.#state = { phase: 'vertical' }
      return null
    }
    const direction: Direction = dx > 0 ? 'right' : 'left'
    const reason: IgnoreReason | null = s.start.scrolls[direction]
      ? 'scrolls sideways'
      : s.start.allowed[direction]
        ? null
        : 'nothing to do that way'
    if (reason !== null) {
      this.#state = { phase: 'ignored', reason }
      return null
    }
    s.trail.push(p)
    this.#state = { phase: 'locked', start: s.start, direction, trail: s.trail }
    return { kind: 'drag', direction, dx: travel(s.start, p, direction), first: true }
  }

  #velocity(s: Extract<State, { phase: 'locked' }>, end: Point): number {
    const from = s.trail.find((q) => end.t - q.t <= FLICK_WINDOW_MS && q.t < end.t)
    if (from === undefined) return 0
    return travel(from, end, s.direction) / Math.max(end.t - from.t, 8)
  }
}
