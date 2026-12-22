/** Where the user was in the message body: the selection as text offsets, and how far it was scrolled. */
export interface BodyView {
  readonly start: number
  readonly end: number
  readonly scroll: number
}

export function readTextarea(el: HTMLTextAreaElement): BodyView {
  return { start: el.selectionStart, end: el.selectionEnd, scroll: el.scrollTop }
}

export function restoreTextarea(el: HTMLTextAreaElement, v: BodyView): void {
  el.focus({ preventScroll: true })
  el.setSelectionRange(v.start, v.end)
  el.scrollTop = v.scroll
}

/** The selection of a contenteditable `root`, or null when it is elsewhere. */
export function readEditable(root: HTMLElement): BodyView | null {
  const sel = getSelection()
  if (sel === null || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  const before = document.createRange()
  before.selectNodeContents(root)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  return { start, end: start + range.toString().length, scroll: root.scrollTop }
}

export function restoreEditable(root: HTMLElement, v: BodyView): void {
  root.focus({ preventScroll: true })
  const range = document.createRange()
  range.selectNodeContents(root)
  range.collapse(true)
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let seen = 0
  let startSet = false
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    if (!startSet && v.start <= seen + length) {
      range.setStart(node, v.start - seen)
      startSet = true
    }
    if (startSet && v.end <= seen + length) {
      range.setEnd(node, v.end - seen)
      break
    }
    seen += length
  }
  const sel = getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
  root.scrollTop = v.scroll
}
