import type { EnvelopeAddress } from './imap-shapes.ts'

/** Placeholders Dovecot puts in ENVELOPE for broken addresses; clients have seen them for years. */
export const MISSING_MAILBOX = 'MISSING_MAILBOX'
export const MISSING_DOMAIN = 'MISSING_DOMAIN'
export const SYNTAX_ERROR = 'SYNTAX_ERROR'
export const INVALID_ROUTE = 'INVALID_ROUTE'

type Tok =
  | { readonly t: 'word'; readonly v: string; readonly space: boolean; readonly quoted?: true }
  | { readonly t: 'lit'; readonly v: string; readonly space: boolean }
  | { readonly t: 'comment'; readonly v: string; readonly space: boolean }
  | { readonly t: 'special'; readonly v: string; readonly space: boolean }

const SPECIALS = '()<>[]:;@\\,."'
/** an unterminated quoted string, comment or domain literal: Dovecot gives up on the address there */
const BROKEN: Tok = { t: 'special', v: 'broken', space: false }

function tokenize(s: string): Tok[] {
  const out: Tok[] = []
  let space = false
  let i = 0
  while (i < s.length) {
    const c = s[i] as string
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      space = true
      i++
      continue
    }
    if (c === '"') {
      let v = ''
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\') i++
        v += s[i] ?? ''
      }
      if (i >= s.length) return [...out, BROKEN]
      out.push({ t: 'word', v, space, quoted: true })
      i++
    } else if (c === '(') {
      let depth = 1
      let v = ''
      for (i++; i < s.length && depth; i++) {
        const d = s[i] as string
        if (d === '\\') {
          i++
          v += s[i] ?? ''
          continue
        }
        if (d === '(') depth++
        else if (d === ')' && !--depth) break
        v += d
      }
      if (i >= s.length) return [...out, BROKEN]
      i++
      out.push({ t: 'comment', v, space })
    } else if (c === '[') {
      const end = s.indexOf(']', i)
      if (end < 0) return [...out, BROKEN]
      out.push({ t: 'lit', v: s.slice(i, end + 1), space })
      i = end + 1
    } else if (SPECIALS.includes(c)) {
      out.push({ t: 'special', v: c, space })
      i++
    } else {
      const start = i
      while (i < s.length && !SPECIALS.includes(s[i] as string) && !/[ \t\r\n]/.test(s[i] as string)) i++
      out.push({ t: 'word', v: s.slice(start, i), space })
    }
    space = false
  }
  return out
}

const addr = (name: string | null, adl: string | null, mailbox: string | null, host: string | null) =>
  ({ name: name || null, adl, mailbox, host }) satisfies EnvelopeAddress

class Parser {
  i = 0
  readonly toks: Tok[]
  readonly out: EnvelopeAddress[] = []
  constructor(text: string) {
    this.toks = tokenize(text)
  }

  peek(): Tok | undefined {
    return this.toks[this.i]
  }

  isSpecial(v: string): boolean {
    const t = this.peek()
    return t?.t === 'special' && t.v === v
  }

  comments(): string[] {
    const found: string[] = []
    for (let t = this.peek(); t?.t === 'comment'; t = this.peek()) {
      found.push(t.v)
      this.i++
    }
    return found
  }

  /**
   * Words and dots up to the next other special; comments are collected aside. `name` joins the items with one space
   * where whitespace or a comment separated them: 'John (x) Doe' -> 'John Doe'.
   */
  phrase(): { items: Tok[]; comments: string[]; name: string } {
    const items: Tok[] = []
    const comments: string[] = []
    let name = ''
    let gap = false
    for (let t = this.peek(); t; t = this.peek()) {
      if (t.t === 'comment') {
        comments.push(t.v)
        gap = true
      } else if (t.t === 'word' || (t.t === 'special' && t.v === '.')) {
        // a dot never takes the space before it: 'a . b' -> 'a. b'
        name += (name && (gap || t.space) && t.t === 'word' ? ' ' : '') + t.v
        gap = false
        items.push(t)
      } else break
      this.i++
    }
    return { items, comments, name }
  }

  /** a valid local-part: word *("." word) without whitespace; null otherwise */
  static localPart(items: Tok[]): string | null {
    if (!items.length) return null
    let out = ''
    for (const [n, t] of items.entries()) {
      const wantWord = n % 2 === 0
      if ((t.t === 'word') !== wantWord || (n > 0 && t.space)) return null
      out += t.v
    }
    return items.length % 2 ? out : null
  }

  /** dot-atom or domain literal; null when malformed */
  domain(): string | null {
    let out = ''
    let wantPart = true
    for (let t = this.peek(); t; t = this.peek()) {
      if (t.t === 'comment' && wantPart) {
        this.i++
        continue
      }
      if (wantPart && (t.t === 'word' || t.t === 'lit')) out += t.v
      else if (!wantPart && t.t === 'special' && t.v === '.') out += '.'
      else break
      wantPart = !wantPart
      this.i++
    }
    return out && !wantPart ? out : null
  }

  /** after `<`: [route ":"] local "@" domain ">" */
  angle(name: string): void {
    this.i++
    this.comments()
    let adl: string | null = null
    if (this.isSpecial('@')) {
      const start = this.i
      while (this.peek() && !this.isSpecial(':') && !this.isSpecial('>')) this.i++
      adl = this.toks
        .slice(start, this.i)
        .filter((t) => t.t !== 'comment')
        .map((t) => t.v)
        .join('')
      if (this.isSpecial(':')) this.i++
      else adl = INVALID_ROUTE
    }
    if (this.isSpecial('>')) {
      this.i++
      this.out.push(addr(name, adl, MISSING_MAILBOX, MISSING_DOMAIN))
      return
    }
    const local = Parser.localPart(this.phrase().items)
    let host: string = MISSING_DOMAIN
    if (this.isSpecial('@')) {
      this.i++
      host = this.domain() ?? SYNTAX_ERROR
    }
    this.comments()
    if (this.isSpecial('>')) this.i++
    else host = SYNTAX_ERROR
    this.out.push(addr(name, adl, local ?? MISSING_MAILBOX, host))
  }

  /** one mailbox or group; false stops the list, as Dovecot stops at the first syntax error */
  element(inGroup: boolean): boolean {
    const { items, comments, name } = this.phrase()
    const t = this.peek()
    const special = t?.t === 'special' ? t.v : t ? 'junk' : 'end'
    if (special === 'broken') {
      this.out.push(addr(null, null, MISSING_MAILBOX, MISSING_DOMAIN))
      return false
    }
    if (special === '<') {
      this.angle(name)
      return true
    }
    const local = Parser.localPart(items)
    if (special === '@') {
      this.i++
      if (local === null && items.length) {
        this.out.push(addr(name, null, MISSING_MAILBOX, MISSING_DOMAIN))
        return false
      }
      const host = this.domain() ?? MISSING_DOMAIN
      const after = this.comments()
      this.out.push(addr([...comments, ...after][0] ?? null, null, local ?? MISSING_MAILBOX, host))
      return true
    }
    if (special === ':' && !inGroup) {
      this.i++
      this.out.push(addr(null, null, name, null))
      this.group()
      return true
    }
    // an atom without @ is a mailbox (a comment names it); several words or a quoted string are a name
    if (local !== null && !items.some((i) => i.t === 'word' && i.quoted))
      this.out.push(addr(comments[0] ?? null, null, local, MISSING_DOMAIN))
    else this.out.push(addr(name, null, MISSING_MAILBOX, MISSING_DOMAIN))
    return special === ',' || special === ';' || special === 'end'
  }

  group(): void {
    let open = true
    while (open && this.peek()) {
      this.comments()
      if (this.isSpecial(';')) break
      if (this.isSpecial(',')) {
        this.i++
        continue
      }
      open = this.element(true) && this.separator(true)
    }
    if (this.isSpecial(';')) this.i++
    this.out.push(addr(null, null, null, null))
  }

  /** consumes `,`; true when another element may follow */
  separator(inGroup: boolean): boolean {
    this.comments()
    if (this.isSpecial(',')) {
      this.i++
      return true
    }
    return inGroup ? false : !this.peek()
  }

  list(): EnvelopeAddress[] {
    for (;;) {
      this.comments()
      if (!this.peek()) break
      if (this.isSpecial(',')) {
        this.i++
        this.out.push(addr(null, null, MISSING_MAILBOX, MISSING_DOMAIN))
        continue
      }
      if (!this.element(false) || !this.separator(false)) break
    }
    return this.out
  }
}

/** RFC 5322 §3.4 address-list into ENVELOPE address structures (RFC 9051 §7.5.2), lenient like Dovecot. */
export function parseAddresses(text: string): EnvelopeAddress[] {
  return new Parser(text).list()
}
