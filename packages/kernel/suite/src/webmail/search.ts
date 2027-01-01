import type { Filter, FilterCondition, Id } from './jmap/types.ts'
import { labelKeyword } from './labels.ts'
import { mailModel } from './state/mail-model.i18n.ts'

/**
 * The search box language, modelled on Fastmail's: free text, `field:value` operators, `"quoted phrases"`,
 * `-` to negate, `OR` between terms, and parentheses.
 *
 * Operators: from: to: cc: bcc: subject: body: in: label: has:attachment|star is:unread|read|flagged|starred|draft|answered
 * before: after: (YYYY-MM-DD, YYYY/MM/DD, today, yesterday, or Nd/Nw/Nm/Ny ago) larger: smaller: (bytes, k, M, G).
 */
export interface SearchOptions {
  /** Maps an `in:` value (a folder name, path `a/b`, or role such as `sent`) to a mailbox id. */
  readonly mailbox?: (name: string) => Id | undefined
  /** Maps a `label:` value (a label's slug or name) to its slug. */
  readonly label?: (name: string) => string | undefined
  readonly now?: Date
  /** Minutes to add to local time to get UTC (`Date#getTimezoneOffset`); default the host zone's offset on each date. */
  readonly tzOffsetMinutes?: number
}

export interface ParsedSearch {
  /** `null` for an empty query. */
  readonly filter: Filter | null
  /** Positive free-text terms, for highlighting. */
  readonly terms: readonly string[]
  /** True when an `in:` operator scoped the search, so the caller must not add its default scope. */
  readonly scoped: boolean
  readonly errors: readonly string[]
}

type Token =
  | { readonly kind: 'word'; readonly field: string | undefined; readonly value: string; readonly quoted: boolean }
  | { readonly kind: 'not' | 'or' | 'open' | 'close' }

const FIELDS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'body',
  'in',
  'has',
  'is',
  'label',
  'before',
  'after',
  'larger',
  'smaller',
])

export function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = input.length
  const readValue = (): { value: string; quoted: boolean } => {
    if (input[i] === '"') {
      const end = input.indexOf('"', i + 1)
      const stop = end === -1 ? n : end
      const value = input.slice(i + 1, stop)
      i = stop + 1
      return { value, quoted: true }
    }
    const start = i
    while (i < n && !/[\s()]/.test(input[i] as string)) i++
    return { value: input.slice(start, i), quoted: false }
  }
  while (i < n) {
    const c = input[i] as string
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '(' || c === ')') {
      tokens.push({ kind: c === '(' ? 'open' : 'close' })
      i++
      continue
    }
    const prev = tokens.at(-1)
    if (c === '-' && i + 1 < n && !/[\s-]/.test(input[i + 1] as string)) {
      tokens.push({ kind: 'not' })
      i++
      continue
    }
    const field = /^([a-z]+):(?=\S)/i.exec(input.slice(i))
    if (field !== null && FIELDS.has((field[1] as string).toLowerCase())) {
      i += field[0].length
      tokens.push({ kind: 'word', field: (field[1] as string).toLowerCase(), ...readValue() })
      continue
    }
    const word = readValue()
    if (!word.quoted && word.value === 'OR' && (prev?.kind === 'word' || prev?.kind === 'close')) {
      tokens.push({ kind: 'or' })
      continue
    }
    if (word.value !== '' || word.quoted) tokens.push({ kind: 'word', field: undefined, ...word })
  }
  return tokens
}

const KEYWORD_IS: Readonly<Record<string, FilterCondition>> = {
  unread: { notKeyword: '$seen' },
  read: { hasKeyword: '$seen' },
  seen: { hasKeyword: '$seen' },
  flagged: { hasKeyword: '$flagged' },
  starred: { hasKeyword: '$flagged' },
  unflagged: { notKeyword: '$flagged' },
  draft: { hasKeyword: '$draft' },
  answered: { hasKeyword: '$answered' },
  replied: { hasKeyword: '$answered' },
}

const SIZE_UNITS: Readonly<Record<string, number>> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
}

export function parseSize(value: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([a-z]*)$/i.exec(value)
  if (m === null) return undefined
  const unit = SIZE_UNITS[(m[2] as string).toLowerCase()]
  return unit === undefined ? undefined : Math.round(Number(m[1]) * unit)
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`

/**
 * Local midnight of the given day as a JMAP UTCDate, or `undefined` for an unreadable date. Without
 * `tzOffsetMinutes` the day is in the host zone, at that day's own offset.
 */
export function parseDate(value: string, now: Date, tzOffsetMinutes?: number): string | undefined {
  const local = new Date(
    tzOffsetMinutes === undefined
      ? Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
      : now.getTime() - tzOffsetMinutes * 60_000,
  )
  let y = local.getUTCFullYear()
  let m = local.getUTCMonth()
  let d = local.getUTCDate()
  const v = value.toLowerCase()
  const abs = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v)
  const rel = /^(\d+)([dwmy])$/.exec(v)
  if (abs !== null) {
    y = Number(abs[1])
    m = Number(abs[2]) - 1
    d = Number(abs[3])
    const check = new Date(Date.UTC(y, m, d))
    if (check.getUTCMonth() !== m || check.getUTCDate() !== d) return undefined
  } else if (v === 'yesterday') d -= 1
  else if (rel !== null) {
    const k = Number(rel[1])
    if (rel[2] === 'd') d -= k
    else if (rel[2] === 'w') d -= 7 * k
    else if (rel[2] === 'm') m -= k
    else y -= k
  } else if (v !== 'today') return undefined
  const ms = tzOffsetMinutes === undefined ? new Date(y, m, d).getTime() : Date.UTC(y, m, d) + tzOffsetMinutes * 60_000
  // RFC 3339 has no year before 0000; a relative date far enough back is that, or past what a Date holds (NaN)
  return new Date(ms).getUTCFullYear() >= 0 ? utc(ms) : undefined
}

/** Parentheses and `-` nest this deep at most: the parser recurses per level. */
const MAX_DEPTH = 100

class Parser {
  readonly #tokens: Token[]
  #pos = 0
  readonly #opts: SearchOptions
  readonly terms: string[] = []
  readonly errors: string[] = []
  scoped = false
  #depth = 0
  #tooDeep = false

  constructor(tokens: Token[], opts: SearchOptions) {
    this.#tokens = tokens
    this.#opts = opts
  }

  parse(): Filter | null {
    const filter = this.#or(false)
    while (this.#pos < this.#tokens.length) {
      this.errors.push(mailModel.t('search.unmatched'))
      this.#pos++
      const more = this.#or(false)
      if (more !== null) return filter === null ? more : and([filter, more])
    }
    return filter
  }

  #or(negated: boolean): Filter | null {
    const parts: Filter[] = []
    for (;;) {
      const part = this.#and(negated)
      if (part !== null) parts.push(part)
      if (this.#tokens[this.#pos]?.kind !== 'or') break
      this.#pos++
    }
    if (parts.length <= 1) return parts[0] ?? null
    return { operator: 'OR', conditions: parts }
  }

  #and(negated: boolean): Filter | null {
    const parts: Filter[] = []
    for (;;) {
      const t = this.#tokens[this.#pos]
      if (t === undefined || t.kind === 'or' || t.kind === 'close') break
      const unary = this.#unary(negated)
      if (unary !== null) parts.push(unary)
    }
    return parts.length === 0 ? null : and(parts)
  }

  #unary(negated: boolean): Filter | null {
    const t = this.#tokens[this.#pos++] as Token
    if (t.kind !== 'word' && this.#depth >= MAX_DEPTH) {
      this.errors.push(mailModel.t('search.tooDeep'))
      this.#tooDeep = true
      this.#pos = this.#tokens.length
      return null
    }
    if (t.kind === 'not') {
      const next = this.#tokens[this.#pos]?.kind
      if (next === undefined || next === 'or' || next === 'close') return null
      this.#depth++
      const inner = this.#unary(!negated)
      this.#depth--
      return inner === null ? null : { operator: 'NOT', conditions: [inner] }
    }
    if (t.kind === 'open') {
      this.#depth++
      const inner = this.#or(negated)
      this.#depth--
      if (this.#tokens[this.#pos]?.kind === 'close') this.#pos++
      else if (!this.#tooDeep) this.errors.push(mailModel.t('search.missingClose'))
      return inner
    }
    // #and stops at `or` and `close`, so a word is all that is left.
    const word = t as Extract<Token, { kind: 'word' }>
    return this.#condition(word.field, word.value, negated)
  }

  #condition(field: string | undefined, value: string, negated: boolean): FilterCondition | null {
    const opts = this.#opts
    const now = opts.now ?? new Date()
    switch (field) {
      case undefined:
        if (!negated) this.terms.push(value)
        return { text: value }
      case 'from':
      case 'to':
      case 'cc':
      case 'bcc':
      case 'subject':
      case 'body':
        if (!negated && field !== 'from' && field !== 'to') this.terms.push(value)
        return { [field]: value }
      case 'has': {
        const v = value.toLowerCase()
        if (v === 'attachment' || v === 'attachments') return { hasAttachment: true }
        if (v === 'star' || v === 'flag') return { hasKeyword: '$flagged' }
        break
      }
      case 'is': {
        const c = KEYWORD_IS[value.toLowerCase()]
        if (c !== undefined) return c
        break
      }
      case 'in': {
        if (/^(anywhere|all)$/i.test(value)) {
          this.scoped = true
          return null
        }
        const id = opts.mailbox?.(value)
        if (id !== undefined) {
          this.scoped = true
          return { inMailbox: id }
        }
        this.errors.push(mailModel.t('search.noFolder', { name: value }))
        return null
      }
      case 'label': {
        const slug = opts.label?.(value)
        if (slug !== undefined) return { hasKeyword: labelKeyword(slug) }
        this.errors.push(mailModel.t('search.noLabel', { name: value }))
        return null
      }
      case 'before':
      case 'after': {
        const date = parseDate(value, now, opts.tzOffsetMinutes)
        if (date !== undefined) return { [field]: date }
        break
      }
      default: {
        const size = parseSize(value)
        if (size !== undefined) return field === 'larger' ? { minSize: size } : { maxSize: size }
      }
    }
    this.errors.push(mailModel.t('search.unreadable', { term: `${field}:${value}` }))
    return null
  }
}

/** ANDs filters, merging plain conditions with distinct keys into one condition object. */
export function and(parts: readonly Filter[]): Filter {
  const merged: Record<string, unknown>[] = []
  const rest: Filter[] = []
  for (const part of parts) {
    if ('operator' in part) {
      rest.push(part)
      continue
    }
    const target = merged.find((m) => Object.keys(part).every((k) => !(k in m)))
    if (target === undefined) merged.push({ ...part })
    else Object.assign(target, part)
  }
  const all = [...(merged as FilterCondition[]), ...rest]
  return all.length === 1 ? (all[0] as Filter) : { operator: 'AND', conditions: all }
}

export function parseSearch(input: string, opts: SearchOptions = {}): ParsedSearch {
  const parser = new Parser(tokenize(input), opts)
  const filter = parser.parse()
  return { filter, terms: parser.terms, scoped: parser.scoped, errors: parser.errors }
}

/**
 * The filter for a mailbox view or a search. A search without `in:` covers every folder except those in
 * `exclude` (Trash and Junk, as Fastmail does).
 */
export function searchFilter(parsed: ParsedSearch, exclude: readonly Id[]): Filter | null {
  if (parsed.filter === null) return null
  if (parsed.scoped || exclude.length === 0) return parsed.filter
  return and([parsed.filter, { inMailboxOtherThan: exclude }])
}
