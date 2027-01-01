import {
  type Direction,
  type Point,
  SwipeGesture,
  type SwipeAction,
  settleMs,
  swipeActions,
  type Update,
} from '../../src/webmail/swipe.ts'

/** Where the folders are a drawer over the message (styles.css), and swipes navigate. */
export const PHONE = '(max-width: 700px)'
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

/**
 * `localStorage['haraka:swipe-debug'] = '1'` shows one line at the foot of the screen for every gesture that ends:
 * what it did, or why it was ignored. Only a real phone shows how a hand really swipes.
 */
const DEBUG_KEY = 'haraka:swipe-debug'

const FIELDS = 'input, textarea, select, [contenteditable]:not([contenteditable=false])'

const elementOf = (node: Node | null): Element | null =>
  node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : (node?.parentElement ?? null)

/**
 * Whether something under the finger, out through the frames, scrolls sideways: a swipe to the right scrolls it back
 * (scrollLeft above 0), a swipe to the left scrolls it on.
 */
function scrollsSideways(node: Node | null): Record<Direction, boolean> {
  const scrolls = { left: false, right: false }
  for (
    let el = elementOf(node);
    el !== null;
    el = el.parentElement ?? el.ownerDocument.defaultView?.frameElement ?? null
  ) {
    if (el.scrollWidth <= el.clientWidth) continue
    const overflow = el.ownerDocument.defaultView?.getComputedStyle(el).overflowX
    if (overflow !== 'auto' && overflow !== 'scroll' && el !== el.ownerDocument.scrollingElement) continue
    if (el.scrollLeft > 0) scrolls.right = true
    if (el.scrollLeft + el.clientWidth < el.scrollWidth - 1) scrolls.left = true
  }
  return scrolls
}

/** How the screen follows the finger, and where it comes to rest. */
interface View {
  follow(dx: number): void
  /** Comes to rest where the release chose; `act` makes the change of a commit, as the screen is ready for it. */
  settle(commit: boolean, act: () => void): void
}

/** The folders drawer: its edge and the scrim follow the finger (styles.css, `.nav-drag`). */
class DrawerView implements View {
  readonly #app: HTMLElement
  readonly #opening: boolean
  readonly #width: number
  readonly #paint: (apply: () => void) => void

  constructor(app: HTMLElement, opening: boolean, paint: (apply: () => void) => void) {
    this.#app = app
    this.#opening = opening
    this.#paint = paint
    const drawer = [app.querySelector<HTMLElement>('.rail'), app.querySelector<HTMLElement>('.sidebar')]
    this.#width = drawer.reduce((sum, el) => sum + (el?.offsetWidth ?? 0), 0) || 300
    app.style.setProperty('--nav-w', `${this.#width}px`)
    app.style.setProperty('--nav-p', opening ? '0' : '1')
    app.classList.add('nav-drag')
  }

  follow(dx: number): void {
    const fraction = Math.min(1, dx / this.#width)
    this.#paint(() => this.#app.style.setProperty('--nav-p', String(this.#opening ? fraction : 1 - fraction)))
  }

  settle(commit: boolean, act: () => void): void {
    if (commit) act()
    // The page renders the open or closed state first; dropping the drag class then lets the CSS transition carry
    // the drawer from where the finger left it.
    requestAnimationFrame(() => {
      this.#app.classList.remove('nav-drag')
      this.#app.style.removeProperty('--nav-p')
      this.#app.style.removeProperty('--nav-w')
    })
  }
}

/** The open message, contact or file: it follows the finger to the right and fades. */
class PaneView implements View {
  readonly #pane: HTMLElement
  readonly #width: number
  readonly #paint: (apply: () => void) => void
  #dx = 0

  constructor(pane: HTMLElement, width: number, paint: (apply: () => void) => void) {
    this.#pane = pane
    this.#width = width
    this.#paint = paint
    pane.style.willChange = 'transform, opacity'
  }

  follow(dx: number): void {
    this.#dx = dx
    this.#paint(() => {
      this.#pane.style.transform = `translateX(${dx}px)`
      this.#pane.style.opacity = String(1 - 0.5 * Math.min(1, dx / this.#width))
    })
  }

  settle(commit: boolean, act: () => void): void {
    const from = { transform: `translateX(${this.#dx}px)`, opacity: this.#pane.style.opacity || '1' }
    const to = commit
      ? { transform: `translateX(${this.#width}px)`, opacity: '0.5' }
      : { transform: 'none', opacity: '1' }
    const animation = this.#pane.animate([from, to], {
      duration: settleMs(matchMedia(REDUCED_MOTION).matches),
      easing: 'ease-out',
      fill: 'forwards',
    })
    const rest = (): void => {
      if (commit) act()
      this.#clearWhenHidden(commit, animation)
    }
    animation.finished.then(rest, rest)
  }

  /** The route changes a few frames after `act`; a committed pane stays off screen until the app has hidden it. */
  #clearWhenHidden(commit: boolean, animation: Animation): void {
    const app = this.#pane.parentElement
    let frames = 0
    const wait = (): void => {
      if (commit && app?.classList.contains('has-open') === true && ++frames < 30)
        return void requestAnimationFrame(wait)
      animation.cancel()
      this.#pane.style.transform = ''
      this.#pane.style.opacity = ''
      this.#pane.style.willChange = ''
    }
    wait()
  }
}

export interface SwipeHost {
  /** The folders drawer is open, and compose is up. */
  screen(): { readonly drawer: boolean; readonly composing: boolean }
  openFolders(): void
  closeFolders(): void
}

/**
 * Swipes between the screens of a phone: one gesture controller over the whole document and the message frames.
 * Listeners are passive and the page's own scrolling is left alone: a swipe that scrolls is never one.
 *
 * iOS Safari's own back swipe from the left edge (about 20 px) cannot be prevented. Routes are hashes, so in a message
 * it returns to the list like this swipe does; on the list it leaves the site.
 */
export class SwipeNav {
  /** The open message, contact or file's way back to its list; set by the screen while one is open. */
  back: (() => void) | null = null
  readonly #host: SwipeHost
  readonly #gesture = new SwipeGesture()
  #actions: Readonly<Record<Direction, SwipeAction | null>> = { left: null, right: null }
  #view: View | null = null
  #paint: (() => void) | null = null
  #raf = 0

  constructor(host: SwipeHost) {
    this.#host = host
  }

  attach(): () => void {
    const stop = this.#listen(document, null)
    const hidden = (): void => {
      if (document.visibilityState === 'hidden') this.#apply(this.#gesture.cancel())
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', hidden)
      this.#apply(this.#gesture.cancel())
    }
  }

  /**
   * A message body's frame is a document of its own: Chromium runs this page's listeners in it, WebKit does not
   * (the frame is sandboxed without scripts), and the strip over its left edge takes the touch there instead.
   */
  watchFrame(frame: HTMLIFrameElement): void {
    const doc = frame.contentDocument
    if (doc !== null) this.#listen(doc, frame)
  }

  #listen(doc: Document, frame: HTMLIFrameElement | null): () => void {
    const point = (t: Touch, e: Event): Point => {
      const at = frame === null ? { left: 0, top: 0 } : frame.getBoundingClientRect()
      const border = frame === null ? { x: 0, y: 0 } : { x: frame.clientLeft, y: frame.clientTop }
      return { x: t.clientX + at.left + border.x, y: t.clientY + at.top + border.y, t: e.timeStamp }
    }
    const start = (e: TouchEvent): void => {
      if (e.touches.length > 1) {
        this.#apply(this.#gesture.extraFinger())
        return
      }
      const t = e.touches[0]
      if (t === undefined || !matchMedia(PHONE).matches || document.querySelector('dialog[open]') !== null) return
      this.#apply(this.#gesture.cancel())
      const screen = this.#host.screen()
      this.#actions = swipeActions({ ...screen, detail: this.back !== null })
      const target = e.target as Node | null
      this.#gesture.start({
        ...point(t, e),
        width: innerWidth,
        fingers: e.touches.length,
        allowed: { left: this.#actions.left !== null, right: this.#actions.right !== null },
        field: Boolean(elementOf(target)?.closest(FIELDS)),
        selecting: doc.getSelection()?.isCollapsed === false,
        scrolls: scrollsSideways(target),
      })
    }
    const move = (e: TouchEvent): void => {
      const t = e.touches[0]
      if (t !== undefined) this.#apply(this.#gesture.move(point(t, e)))
    }
    const end = (e: TouchEvent): void => {
      const t = e.changedTouches[0]
      if (t !== undefined) this.#apply(this.#gesture.end(point(t, e)))
    }
    const cancel = (): void => this.#apply(this.#gesture.cancel())
    const passive = { passive: true }
    doc.addEventListener('touchstart', start as EventListener, passive)
    doc.addEventListener('touchmove', move as EventListener, passive)
    doc.addEventListener('touchend', end as EventListener, passive)
    doc.addEventListener('touchcancel', cancel, passive)
    return () => {
      doc.removeEventListener('touchstart', start as EventListener)
      doc.removeEventListener('touchmove', move as EventListener)
      doc.removeEventListener('touchend', end as EventListener)
      doc.removeEventListener('touchcancel', cancel)
    }
  }

  #apply(u: Update | null): void {
    if (u === null) return
    if (u.kind === 'ignored') {
      this.#log(`swipe ignored: ${u.reason}`)
      return
    }
    if (u.kind === 'drag') {
      if (u.first) this.#view = this.#viewFor(this.#actions[u.direction])
      this.#view?.follow(u.dx)
      return
    }
    const action = this.#actions[u.direction]
    const view = this.#view
    this.#view = null
    cancelAnimationFrame(this.#raf)
    this.#raf = 0
    this.#paint = null
    const commit = u.kind === 'release' && u.commit
    const act = (): void => this.#act(action)
    if (view !== null) view.settle(commit, act)
    else if (commit) act()
    this.#log(
      u.kind === 'abort'
        ? `swipe ${u.direction} aborted: ${u.reason}`
        : `swipe ${u.direction}${commit ? '' : ' cancelled'}: ${action}, dx=${Math.round(u.dx)} v=${u.velocity.toFixed(1)}`,
    )
  }

  #act(action: SwipeAction | null): void {
    if (action === 'back') this.back?.()
    else if (action === 'open folders') this.#host.openFolders()
    else if (action === 'close folders') this.#host.closeFolders()
  }

  /** At most one paint per frame: the latest position wins. */
  #schedule = (apply: () => void): void => {
    this.#paint = apply
    if (this.#raf !== 0) return
    this.#raf = requestAnimationFrame(() => {
      this.#raf = 0
      const paint = this.#paint
      this.#paint = null
      paint?.()
    })
  }

  #viewFor(action: SwipeAction | null): View | null {
    const app = document.querySelector<HTMLElement>('.app')
    if (app === null || action === null) return null
    if (action !== 'back') return new DrawerView(app, action === 'open folders', this.#schedule)
    const pane = app.querySelector<HTMLElement>(':scope > .reader-col')
    return pane === null ? null : new PaneView(pane, innerWidth, this.#schedule)
  }

  #log(line: string): void {
    if (localStorage.getItem(DEBUG_KEY) !== '1') return
    let el = document.querySelector('.swipe-debug')
    if (el === null) {
      el = document.createElement('div')
      el.className = 'swipe-debug'
      document.body.append(el)
    }
    el.textContent = line
  }
}
