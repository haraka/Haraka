import type { CDPSession, Page } from '@playwright/test'

interface Spot {
  readonly x: number
  readonly y: number
  /** The touch lands in the message body's frame (a document of its own). */
  readonly frame?: boolean
}

/** A touch that moves farther than this is no long press (Android's slop, as ui/webmail/long-press.ts). */
const LEAVE_PX = 12

/**
 * One or two fingers on the page, moved step by step with real pauses between the steps.
 *
 * Chromium gets real touches through the DevTools protocol: the browser's own input pipeline, so its scrolling and
 * its touch-action rules apply. Playwright's WebKit cannot construct a Touch, so there the same sequences are
 * synthetic events carrying the touch lists: they exercise the page's listeners and no browser scrolling.
 */
export class Finger {
  readonly #page: Page
  readonly #cdp: CDPSession | null
  #x: number
  #y: number
  #second: { x: number; y: number } | null = null
  /** The clock of the events, in seconds: the pauses are exact, however slow the round trips are. */
  #clock = Date.now() / 1000

  private constructor(page: Page, cdp: CDPSession | null, at: Spot) {
    this.#page = page
    this.#cdp = cdp
    this.#x = at.x
    this.#y = at.y
  }

  static async down(page: Page, browserName: string, at: Spot): Promise<Finger> {
    const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : null
    const finger = new Finger(page, cdp, at)
    await finger.#send('touchStart', at)
    return finger
  }

  /** A second finger lands at `at`. */
  async secondDown(at: Spot): Promise<void> {
    this.#second = { x: at.x, y: at.y }
    await this.#send('touchStart', at)
  }

  async to(x: number, y: number, pauseMs = 10): Promise<void> {
    await this.#page.waitForTimeout(pauseMs)
    this.#clock += pauseMs / 1000
    this.#x = x
    this.#y = y
    await this.#send('touchMove')
  }

  /**
   * A straight path taking about `ms`, in equal steps after a first one that leaves the long-press slop at once: the
   * page's hold timer runs on the wall clock, which a loaded machine stretches past the finger's own.
   */
  async drag(dx: number, dy: number, ms: number, steps = 12): Promise<void> {
    const [x, y] = [this.#x, this.#y]
    const length = Math.hypot(dx, dy)
    const lead = length > 2 * LEAVE_PX ? LEAVE_PX / length : 0
    if (lead > 0) await this.to(x + dx * lead, y + dy * lead, 0)
    for (let i = 1; i <= steps; i++)
      await this.to(x + dx * (lead + ((1 - lead) * i) / steps), y + dy * (lead + ((1 - lead) * i) / steps), ms / steps)
  }

  async up(): Promise<void> {
    await this.#send('touchEnd')
    await this.#settle()
  }

  async cancel(): Promise<void> {
    await this.#send('touchCancel')
    await this.#settle()
  }

  /** Down, a drag, up. */
  static async swipe(
    page: Page,
    browserName: string,
    at: Spot,
    dx: number,
    dy: number,
    ms = 150,
    steps = 12,
  ): Promise<void> {
    const finger = await Finger.down(page, browserName, at)
    await finger.drag(dx, dy, ms, steps)
    await finger.up()
  }

  async #settle(): Promise<void> {
    await this.#cdp?.detach()
  }

  async #send(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', landing?: Spot): Promise<void> {
    const points = [{ x: this.#x, y: this.#y, id: 1 }]
    if (this.#second !== null) points.push({ ...this.#second, id: 2 })
    if (this.#cdp !== null) {
      const live = type === 'touchEnd' || type === 'touchCancel' ? [] : points
      await this.#cdp.send('Input.dispatchTouchEvent', {
        type,
        timestamp: this.#clock,
        touchPoints: live.map((p) => ({ x: p.x, y: p.y, id: p.id })),
      })
      return
    }
    await this.#page.evaluate(
      ({ type, points, landing, stamp }) => {
        const w = window as unknown as { __finger?: { target: Element | Document; box: { left: number; top: number } } }
        if (type === 'touchStart' && landing !== undefined && w.__finger === undefined) {
          const frame = landing.frame ? document.querySelector<HTMLIFrameElement>('iframe[title="Message body"]') : null
          const doc = frame?.contentDocument ?? document
          const rect = frame?.getBoundingClientRect()
          const box =
            rect === undefined || frame === null
              ? { left: 0, top: 0 }
              : { left: rect.left + frame.clientLeft, top: rect.top + frame.clientTop }
          w.__finger = { target: doc.elementFromPoint(landing.x - box.left, landing.y - box.top) ?? doc.body, box }
        }
        const state = w.__finger
        if (state === undefined) return
        const { target, box } = state
        const touchOf = (p: { x: number; y: number; id: number }) => ({
          identifier: p.id,
          target,
          clientX: p.x - box.left,
          clientY: p.y - box.top,
        })
        const ended = type === 'touchEnd' || type === 'touchCancel'
        const e = new Event(type.toLowerCase(), { bubbles: true, cancelable: true })
        Object.defineProperties(e, {
          // The page measures speed with the events' timestamps, which a loaded machine would stretch.
          timeStamp: { value: stamp },
          touches: { value: ended ? [] : points.map(touchOf) },
          changedTouches: { value: points.slice(-1).map(touchOf) },
        })
        target.dispatchEvent(e)
        if (ended) w.__finger = undefined
      },
      { type, points, landing, stamp: this.#clock * 1000 },
    )
  }
}
