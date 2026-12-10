import { casemap } from '@haraka/message-index'
import { RE2JS } from 're2js'

/** RFC 4790 comparators. `i;octet` and `i;ascii-casemap` need no `require` (RFC 5228 §2.7.3). */
export type ComparatorName = 'i;octet' | 'i;ascii-casemap' | 'i;ascii-numeric' | 'i;unicode-casemap'

export const COMPARATORS: readonly ComparatorName[] = [
  'i;octet',
  'i;ascii-casemap',
  'i;ascii-numeric',
  'i;unicode-casemap',
]

/** RFC 5231 relational operators. */
export type Relation = 'gt' | 'ge' | 'lt' | 'le' | 'eq' | 'ne'

export const RELATIONS: readonly Relation[] = ['gt', 'ge', 'lt', 'le', 'eq', 'ne']

export type MatchType =
  | { readonly type: 'is' | 'contains' | 'matches' | 'regex' | 'list' }
  | { readonly type: 'value' | 'count'; readonly relation: Relation }

export interface Matcher {
  readonly comparator: ComparatorName
  readonly match: MatchType
}

/** Bounds a single pattern; RE2 matching is linear in the input, so only compile size needs a cap. */
export const MAX_PATTERN_LENGTH = 4096

export class PatternError extends Error {}

const asciiLower = (s: string) => s.replace(/[A-Z]+/g, (c) => c.toLowerCase())

export function fold(comparator: ComparatorName, s: string): string {
  switch (comparator) {
    case 'i;ascii-casemap':
      return asciiLower(s)
    case 'i;unicode-casemap':
      return casemap(s)
    default:
      return s
  }
}

/** RFC 4790 §9.1: the leading digits as a number; a string without one is positive infinity. */
function numeric(s: string): bigint | null {
  const m = /^[0-9]+/.exec(s)
  return m ? BigInt(m[0]) : null
}

/** Ordering under a comparator: negative, zero or positive. Code point order equals UTF-8 octet order. */
export function compare(comparator: ComparatorName, a: string, b: string): number {
  if (comparator === 'i;ascii-numeric') {
    const x = numeric(a)
    const y = numeric(b)
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
    return x < y ? -1 : x > y ? 1 : 0
  }
  const fa = fold(comparator, a)
  const fb = fold(comparator, b)
  if (fa === fb) return 0
  const ia = fa[Symbol.iterator]()
  const ib = fb[Symbol.iterator]()
  for (;;) {
    const ca = ia.next()
    const cb = ib.next()
    if (ca.done || cb.done) return ca.done ? -1 : 1
    if (ca.value !== cb.value) return (ca.value.codePointAt(0) as number) - (cb.value.codePointAt(0) as number)
  }
}

export function relationHolds(relation: Relation, order: number): boolean {
  switch (relation) {
    case 'gt':
      return order > 0
    case 'ge':
      return order >= 0
    case 'lt':
      return order < 0
    case 'le':
      return order <= 0
    case 'eq':
      return order === 0
    case 'ne':
      return order !== 0
  }
}

/** `*` and `?` with `\` escapes (RFC 5228 §2.7.1) as an RE2 pattern; each wildcard is a non-greedy group (RFC 5229). */
export function globToRegex(glob: string): string {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*') out += '(.*?)'
    else if (c === '?') out += '(.)'
    else if (c === '\\' && i + 1 < glob.length) out += quote(glob[++i] as string)
    else out += quote(c)
  }
  return `^${out}$`
}

const quote = (c: string) => (/[\\^$.|?*+()[\]{}]/.test(c) ? `\\${c}` : c)

const compiled = new Map<string, RE2JS>()
const MAX_CACHED = 512

/** Compiles (and caches) an RE2 pattern; throws `PatternError` for one RE2 refuses or one over the size cap. */
export function compileRegex(pattern: string, caseInsensitive: boolean): RE2JS {
  const key = `${caseInsensitive ? 'i' : 's'}${pattern}`
  const hit = compiled.get(key)
  if (hit) return hit
  if (pattern.length > MAX_PATTERN_LENGTH) throw new PatternError(`pattern longer than ${MAX_PATTERN_LENGTH}`)
  let re: RE2JS
  try {
    re = RE2JS.compile(pattern, RE2JS.DOTALL | (caseInsensitive ? RE2JS.CASE_INSENSITIVE : 0))
  } catch (err) {
    throw new PatternError((err as Error).message)
  }
  if (compiled.size >= MAX_CACHED) compiled.delete(compiled.keys().next().value as string)
  compiled.set(key, re)
  return re
}

/**
 * One value against one key. `captures` receives the match variables (${0}…) for `:matches` and `:regex`.
 * `:count` is the caller's (it compares the number of values).
 */
export function matchOne(m: Matcher, value: string, key: string, captures?: string[]): boolean {
  const { comparator, match } = m
  switch (match.type) {
    case 'is':
      return compare(comparator, value, key) === 0
    case 'contains':
      return fold(comparator, value).includes(fold(comparator, key))
    case 'value':
    case 'count':
      return relationHolds(match.relation, compare(comparator, value, key))
    case 'matches': {
      if (!/[*?\\]/.test(key)) {
        const equal = compare(comparator, value, key) === 0
        if (equal && captures) captures.splice(0, captures.length, value)
        return equal
      }
      return regexMatch(globToRegex(fold(comparator, key)), comparator, value, captures, true)
    }
    case 'regex':
      return regexMatch(key, comparator, value, captures, false)
    case 'list':
      return false
  }
}

/**
 * `:matches` folds key and value and matches case-sensitively, so ascii-casemap folds ASCII only; captures come from
 * the original value where folding kept the length. `:regex` (draft-ietf-sieve-regex: POSIX ERE, which RE2 accepts
 * apart from back-references) cannot fold the pattern (`\W` would become `\w`), so it uses RE2's case folding.
 */
function regexMatch(
  pattern: string,
  comparator: ComparatorName,
  value: string,
  captures: string[] | undefined,
  glob: boolean,
): boolean {
  const subject = glob ? fold(comparator, value) : value
  const insensitive = !glob && comparator !== 'i;octet'
  const m = compileRegex(pattern, insensitive).matcher(subject)
  if (!(glob ? m.matches() : m.find())) return false
  if (captures) {
    const source = subject.length === value.length ? value : subject
    captures.length = 0
    for (let i = 0; i <= m.groupCount(); i++) captures.push(source.slice(m.start(i), m.end(i)))
  }
  return true
}
