// Inline Markdown: emphasis, code spans, links, images, HTML tags and bare URLs. One pass over the text, no backtracking.

export interface Span {
  readonly kind: 'bold' | 'italic'
  /** Offsets into `Rendered.text`. */
  readonly start: number
  readonly end: number
}

export interface Link {
  readonly text: string
  /** The target as written, without a title or angle brackets. */
  readonly target: string
  readonly image: boolean
}

export interface Rendered {
  /** The text a reader sees: markup removed, link text kept, images dropped. */
  readonly text: string
  readonly spans: Span[]
  readonly links: Link[]
  /** The contents of the inline code spans. */
  readonly codes: string[]
}

/** What an inline code span becomes in `text`: its content, a one-letter word, or nothing. */
export type CodeMode = 'keep' | 'token' | 'drop'

const PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'
const isSpace = (c: string | undefined) => c === undefined || c === ' ' || c === '\t' || c === '\u00a0'
const isAlnum = (c: string | undefined) => c !== undefined && c.toLowerCase() !== c.toUpperCase()
const TRAILING = '.,;:!?)'

/** The index of the backtick run that closes the one of length `n` at `from`, or -1. */
function closingRun(text: string, from: number, n: number): number {
  for (let j = from + n; j < text.length; j++) {
    if (text[j] !== '`') continue
    let m = 0
    while (text[j + m] === '`') m++
    if (m === n) return j
    j += m - 1
  }
  return -1
}

/** The `]` that closes the `[` at `open`, skipping code spans and escapes; -1 when there is none. */
function closingBracket(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '`') {
      let n = 0
      while (text[i + n] === '`') n++
      const end = closingRun(text, i, n)
      i = end < 0 ? i + n - 1 : end + n - 1
    } else if (c === '[') depth++
    else if (c === ']' && --depth === 0) return i
  }
  return -1
}

/** The `)` that closes the `(` at `open`; -1 when there is none. */
function closingParen(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

function targetOf(raw: string): string {
  const t = raw.trim()
  if (t.startsWith('<')) {
    const end = t.indexOf('>')
    return end < 0 ? t : t.slice(1, end)
  }
  const space = t.indexOf(' ')
  return space < 0 ? t : t.slice(0, space)
}

const isUrlStart = (text: string, i: number) =>
  (text.startsWith('http://', i) || text.startsWith('https://', i)) &&
  (i === 0 || isSpace(text[i - 1]) || text[i - 1] === '(')

const wordEnd = (text: string, from: number): number => {
  let end = from
  while (end < text.length && !isSpace(text[end])) end++
  while (end > from && TRAILING.includes(text[end - 1] as string)) end--
  return end
}

const looksLikeEmail = (word: string): boolean => {
  const at = word.indexOf('@')
  return at > 0 && word.indexOf('.', at) > at + 1 && !word.includes('<') && !word.includes('`')
}

export function render(text: string, code: CodeMode = 'keep'): Rendered {
  const spans: Span[] = []
  const links: Link[] = []
  const codes: string[] = []
  let out = ''

  const walk = (src: string): void => {
    for (let i = 0; i < src.length; ) {
      const c = src[i] as string
      if (c === '\\' && PUNCTUATION.includes(src[i + 1] ?? ' ')) {
        out += src[i + 1]
        i += 2
      } else if (c === '`') {
        let n = 0
        while (src[i + n] === '`') n++
        const end = closingRun(src, i, n)
        if (end < 0) {
          out += src.slice(i, i + n)
          i += n
          continue
        }
        let content = src.slice(i + n, end)
        if (content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '') content = content.slice(1, -1)
        codes.push(content)
        if (code === 'keep') out += content
        else if (code === 'token') out += 'x'
        i = end + n
      } else if (c === '[' || (c === '!' && src[i + 1] === '[')) {
        const image = c === '!'
        const open = image ? i + 1 : i
        const close = closingBracket(src, open)
        const paren = close < 0 || src[close + 1] !== '(' ? -1 : closingParen(src, close + 1)
        if (paren < 0) {
          out += c
          i++
          continue
        }
        const target = targetOf(src.slice(close + 2, paren))
        if (image) links.push({ text: src.slice(open + 1, close), target, image })
        else {
          const before = out.length
          walk(src.slice(open + 1, close))
          links.push({ text: out.slice(before), target, image })
        }
        i = paren + 1
      } else if (c === '*' || c === '_') {
        const bold = src.startsWith(c.repeat(2), i)
        const mark = bold ? c.repeat(2) : c
        const inner = i + mark.length
        const end = src.indexOf(mark, inner)
        // `_` emphasis must not start or end inside a word (snake_case)
        const wordy = c === '_' ? isAlnum(src[i - 1]) || isAlnum(src[end + mark.length]) : !bold && isAlnum(src[i - 1])
        const opens = !isSpace(src[inner]) && src[inner] !== c && !wordy
        const closes = end > inner && !isSpace(src[end - 1]) && (bold || c === '_' || !isAlnum(src[end + 1]))
        if (!opens || !closes) {
          out += c
          i++
          continue
        }
        const start = out.length
        walk(src.slice(inner, end))
        spans.push({ kind: bold ? 'bold' : 'italic', start, end: out.length })
        i = end + mark.length
      } else if (c === '<' && (isAlnum(src[i + 1]) || src[i + 1] === '/' || src[i + 1] === '!')) {
        const end = src.indexOf('>', i)
        const inside = end < 0 ? '' : src.slice(i + 1, end)
        if (end < 0 || inside.includes('<')) {
          out += c
          i++
          continue
        }
        if (!inside.includes(' ') && (inside.includes('://') || looksLikeEmail(inside))) {
          links.push({ text: inside, target: inside, image: false })
          out += 'x'
        }
        i = end + 1
      } else if (
        isUrlStart(src, i) ||
        ((i === 0 || isSpace(src[i - 1])) && looksLikeEmail(src.slice(i, wordEnd(src, i))))
      ) {
        const end = wordEnd(src, i)
        const word = src.slice(i, end)
        if (word.includes('://')) links.push({ text: word, target: word, image: false })
        out += 'x'
        i = end
      } else {
        out += c
        i++
      }
    }
  }
  walk(text)
  return { text: out, spans, links, codes }
}

export const plain = (text: string, code: CodeMode = 'keep'): string => render(text, code).text
