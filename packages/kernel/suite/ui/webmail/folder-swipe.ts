import { opensFolders } from '../../src/webmail/swipe.ts'

/** Where the folders are a drawer over the message (styles.css). */
const PHONE = '(max-width: 700px)'

/** Whether `node` or anything around it, out through the frames, is scrolled sideways. */
function scrolledLeft(node: Node | null): boolean {
  let el = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : (node?.parentElement ?? null)
  while (el !== null) {
    if (el.scrollLeft > 0) return true
    el = el.parentElement ?? el.ownerDocument.defaultView?.frameElement ?? null
  }
  return false
}

/**
 * Calls `open` on a right swipe across `target`. A message body's frame is a document of its own, and its touches
 * never reach the reader around it: it needs its own call.
 */
export function onFolderSwipe(target: Document | HTMLElement, open: () => void): () => void {
  let start: { readonly x: number; readonly y: number; readonly scrollsLeft: boolean } | null = null
  const begin = (e: TouchEvent): void => {
    const t = e.touches[0]
    start =
      e.touches.length === 1 && t !== undefined
        ? { x: t.clientX, y: t.clientY, scrollsLeft: scrolledLeft(e.target as Node | null) }
        : null
  }
  const end = (e: TouchEvent): void => {
    const t = e.changedTouches[0]
    const from = start
    start = null
    if (from === null || t === undefined || !matchMedia(PHONE).matches) return
    const doc = (e.target as Node | null)?.ownerDocument ?? document
    const swipe = {
      dx: t.clientX - from.x,
      dy: t.clientY - from.y,
      scrollsLeft: from.scrollsLeft,
      selecting: doc.getSelection()?.isCollapsed === false,
    }
    if (opensFolders(swipe)) open()
  }
  const cancel = (): void => {
    start = null
  }
  target.addEventListener('touchstart', begin as EventListener, { passive: true })
  target.addEventListener('touchend', end as EventListener)
  target.addEventListener('touchcancel', cancel)
  return () => {
    target.removeEventListener('touchstart', begin as EventListener)
    target.removeEventListener('touchend', end as EventListener)
    target.removeEventListener('touchcancel', cancel)
  }
}
