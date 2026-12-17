/** A finger's move across the open message, touchstart to touchend, in CSS pixels. */
export interface Swipe {
  readonly dx: number
  readonly dy: number
  /** Something under the finger is scrolled sideways: a right swipe scrolls it back. */
  readonly scrollsLeft: boolean
  /** Text is selected: the finger is moving a selection handle. */
  readonly selecting: boolean
}

const MIN_DX = 60

/** A right swipe on the open message opens the folders: far enough, mostly sideways, and not the page's own. */
export const opensFolders = (s: Swipe): boolean =>
  !s.scrollsLeft && !s.selecting && s.dx > MIN_DX && Math.abs(s.dy) < s.dx / 2
