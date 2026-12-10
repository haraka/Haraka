/**
 * RFC 5228 §2 and §8.1 lexical structure. Line endings may be CRLF or bare LF; a script uploaded over ManageSieve
 * keeps whatever the client sent.
 */

export interface Position {
  readonly line: number
  readonly column: number
}

export type Token =
  | { readonly type: 'identifier'; readonly value: string; readonly pos: Position }
  | { readonly type: 'tag'; readonly value: string; readonly pos: Position }
  | { readonly type: 'number'; readonly value: number; readonly pos: Position }
  | { readonly type: 'string'; readonly value: string; readonly multiline: boolean; readonly pos: Position }
  | { readonly type: '[' | ']' | '(' | ')' | '{' | '}' | ';' | ','; readonly pos: Position }
  | { readonly type: 'eof'; readonly pos: Position }

export class SieveSyntaxError extends Error {
  readonly pos: Position
  constructor(message: string, pos: Position) {
    super(`line ${pos.line}: ${message}`)
    this.pos = pos
  }
}

const QUANTIFIER: Readonly<Record<string, number>> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }
const PUNCTUATION = new Set(['[', ']', '(', ')', '{', '}', ';', ','])
const isAlpha = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_'
const isDigit = (c: string) => c >= '0' && c <= '9'

/** Tokens of a whole script; throws `SieveSyntaxError` at the first lexical error. */
export function tokenize(source: string): Token[] {
  const out: Token[] = []
  let i = 0
  let line = 1
  let lineStart = 0
  const pos = (at = i): Position => ({ line, column: at - lineStart + 1 })
  const fail = (message: string, at = i): never => {
    throw new SieveSyntaxError(message, pos(at))
  }
  const newline = (at: number) => {
    line++
    lineStart = at + 1
  }

  while (i < source.length) {
    const c = source[i] as string
    if (c === '\n') {
      newline(i)
      i++
    } else if (c === ' ' || c === '\t' || c === '\r') {
      i++
    } else if (c === '#') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && source[i + 1] === '*') {
      const start = i
      const end = source.indexOf('*/', i + 2)
      if (end < 0) fail('unterminated comment', start)
      for (let j = i; j < end; j++) if (source[j] === '\n') newline(j)
      i = end + 2
    } else if (PUNCTUATION.has(c)) {
      out.push({ type: c as '[', pos: pos() })
      i++
    } else if (c === '"') {
      const start = pos()
      let value = ''
      i++
      for (;;) {
        if (i >= source.length) fail('unterminated string', lineStart + start.column - 1)
        const d = source[i] as string
        if (d === '"') break
        if (d === '\\') {
          i++
          if (i >= source.length) continue
        }
        const e = source[i] as string
        if (e === '\n') newline(i)
        value += e
        i++
      }
      i++
      out.push({ type: 'string', value, multiline: false, pos: start })
    } else if (c === ':') {
      const start = i
      i++
      if (!isAlpha(source[i] ?? '')) fail('a tag needs a name after ":"', start)
      while (i < source.length && (isAlpha(source[i] as string) || isDigit(source[i] as string))) i++
      out.push({ type: 'tag', value: source.slice(start + 1, i).toLowerCase(), pos: pos(start) })
    } else if (isDigit(c)) {
      const start = i
      while (i < source.length && isDigit(source[i] as string)) i++
      let value = Number(source.slice(start, i))
      const q = QUANTIFIER[(source[i] ?? '').toLowerCase()]
      if (q !== undefined) {
        value *= q
        i++
      }
      if (!Number.isSafeInteger(value)) fail('number too large', start)
      if (isAlpha(source[i] ?? '')) fail('unexpected letter after a number', i)
      out.push({ type: 'number', value, pos: pos(start) })
    } else if (isAlpha(c)) {
      const start = i
      while (i < source.length && (isAlpha(source[i] as string) || isDigit(source[i] as string))) i++
      const word = source.slice(start, i)
      if (word.toLowerCase() === 'text' && source[i] === ':') {
        out.push(multiline(start))
      } else out.push({ type: 'identifier', value: word.toLowerCase(), pos: pos(start) })
    } else fail(`unexpected character ${JSON.stringify(c)}`)
  }
  out.push({ type: 'eof', pos: pos() })
  return out

  /** `text:` up to a line holding only ".", with dot-stuffing removed (RFC 5228 §2.4.2). */
  function multiline(start: number): Token {
    const at = pos(start)
    i = start + 5
    while (source[i] === ' ' || source[i] === '\t') i++
    if (source[i] === '#') while (i < source.length && source[i] !== '\n') i++
    else if (source[i] === '\r') i++
    if (source[i] !== '\n') fail('"text:" must end its line', i)
    newline(i)
    i++
    const lines: string[] = []
    for (;;) {
      if (i >= source.length) fail('unterminated multi-line string', start)
      let end = source.indexOf('\n', i)
      if (end < 0) end = source.length
      const raw = source.slice(i, end)
      const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (end < source.length) newline(end)
      i = end + 1
      if (text === '.') break
      lines.push(text.startsWith('.') ? text.slice(1) : text)
    }
    if (i > source.length) i = source.length
    return { type: 'string', value: lines.map((l) => `${l}\r\n`).join(''), multiline: true, pos: at }
  }
}
