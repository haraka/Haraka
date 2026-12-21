/** Where an http(s) address starts and ends in a text. */
export interface UrlSpan {
  readonly start: number
  readonly end: number
  readonly url: string
}

/** A piece of text for display: plain, or an address with its (shortened) text. */
export type LinkPart = string | { readonly href: string; readonly text: string }

const MAX_URL = 2048
const MAX_SHOWN = 60
const CLOSING: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' }
const TRAILING = '.,;:!?\'"'

const endsAddress = (c: string): boolean => c <= ' ' || c === '<' || c === '>' || c === '"' || c === '\u00a0'

const isLetterOrDigit = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c)

function schemeEnd(text: string, i: number): number {
  const c = text[i]
  if (c !== 'h' && c !== 'H') return -1
  const head = text.slice(i, i + 8).toLowerCase()
  if (head === 'https://') return i + 8
  return head.startsWith('http://') ? i + 7 : -1
}

/**
 * The http(s) addresses in `text`, left to right. A single index loop that reads each character once: the scan
 * resumes after every candidate, so no input makes it slower than linear.
 */
export function findUrls(text: string): UrlSpan[] {
  const found: UrlSpan[] = []
  let i = 0
  while (i < text.length) {
    const body = isLetterOrDigit(text[i - 1]) ? -1 : schemeEnd(text, i)
    if (body < 0) {
      i++
      continue
    }
    let end = body
    const open: Record<string, number> = { '(': 0, '[': 0, '{': 0 }
    const close: Record<string, number> = { '(': 0, '[': 0, '{': 0 }
    while (end < text.length && !endsAddress(text[end] as string)) {
      const c = text[end] as string
      if (c in open) (open[c] as number)++
      else if (c in CLOSING) (close[CLOSING[c] as string] as number)++
      end++
    }
    const stop = end
    while (end > body) {
      const c = text[end - 1] as string
      const opener = CLOSING[c]
      if (TRAILING.includes(c)) end--
      else if (opener !== undefined && (close[opener] as number) > (open[opener] as number)) {
        ;(close[opener] as number)--
        end--
      } else break
    }
    const url = text.slice(i, end)
    if (end > body && url.length <= MAX_URL && parses(url)) found.push({ start: i, end, url })
    i = Math.max(stop, i + 1)
  }
  return found
}

function parses(address: string): boolean {
  try {
    const u = new URL(address)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== ''
  } catch {
    return false
  }
}

const shown = (url: string): string => (url.length > MAX_SHOWN ? `${url.slice(0, MAX_SHOWN)}…` : url)

/** `text` as plain strings and links, for rendering as text nodes: nothing in it is ever read as markup. */
export function linkParts(text: string): LinkPart[] {
  const parts: LinkPart[] = []
  let at = 0
  for (const { start, end, url } of findUrls(text)) {
    if (start > at) parts.push(text.slice(at, start))
    parts.push({ href: url, text: shown(url) })
    at = end
  }
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

const MAX_CLIPPED = 2000

/** The first `lines` lines of `text` without leading blank lines or runs of more than one blank line. */
export function clipLines(text: string, lines: number): { text: string; clipped: boolean } {
  const kept: string[] = []
  let clipped = false
  let blank = true
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const isBlank = line.trim() === ''
    if (isBlank && blank) continue
    blank = isBlank
    if (kept.length === lines) {
      if (isBlank) continue
      clipped = true
      break
    }
    kept.push(line)
  }
  const joined = kept.join('\n').trimEnd()
  return joined.length > MAX_CLIPPED ? { text: joined.slice(0, MAX_CLIPPED), clipped: true } : { text: joined, clipped }
}
