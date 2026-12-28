/** How long a finger rests, and how far it may wander, before a touch is a long press (Android's defaults). */
const HOLD_MS = 500
const SLOP_PX = 10

/**
 * Calls `fire` with the touched element when one finger rests on `target`. The touch then ends without its click,
 * and Android's own long-press context menu stays shut.
 */
export function onLongPress(target: HTMLElement, fire: (at: Element) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let start: { readonly x: number; readonly y: number } | null = null
  let fired = false
  const stop = (): void => {
    clearTimeout(timer)
    start = null
  }
  const begin = (e: TouchEvent): void => {
    stop()
    fired = false
    const t = e.touches[0]
    const at = e.target
    if (e.touches.length !== 1 || t === undefined || !(at instanceof Element)) return
    start = { x: t.clientX, y: t.clientY }
    timer = setTimeout(() => {
      start = null
      fired = true
      fire(at)
    }, HOLD_MS)
  }
  const move = (e: TouchEvent): void => {
    const t = e.touches[0]
    if (start !== null && t !== undefined && Math.hypot(t.clientX - start.x, t.clientY - start.y) > SLOP_PX) stop()
  }
  const end = (e: TouchEvent): void => {
    stop()
    if (fired) e.preventDefault()
    fired = false
  }
  const menu = (e: Event): void => {
    // a menu the page opens for the press (an untrusted event) is the press's own
    if (!e.isTrusted || (start === null && !fired)) return
    e.preventDefault()
    e.stopPropagation()
  }
  target.addEventListener('touchstart', begin as EventListener, { passive: true })
  target.addEventListener('touchmove', move as EventListener, { passive: true })
  target.addEventListener('touchend', end as EventListener)
  target.addEventListener('touchcancel', stop)
  target.addEventListener('contextmenu', menu, true)
  return () => {
    stop()
    target.removeEventListener('touchstart', begin as EventListener)
    target.removeEventListener('touchmove', move as EventListener)
    target.removeEventListener('touchend', end as EventListener)
    target.removeEventListener('touchcancel', stop)
    target.removeEventListener('contextmenu', menu, true)
  }
}
