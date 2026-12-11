import type { SearchKeyName, SearchQuery, UidSet } from 'haraka-suite/store'

const DAY_MS = 86_400_000

/** The keys `compileQuery` turns into exact SQL; text and header need the decoded index and stay in JS. */
export const SQL_QUERY_KEYS: readonly SearchKeyName[] = [
  'all',
  'uid',
  'flag',
  'size',
  'date',
  'age',
  'modseq',
  'emailId',
  'threadId',
]

export interface Compiled {
  /** A non-null boolean over `m` (a messages row). */
  readonly sql: string
  /** False: `sql` selects a superset and `matchesQuery` decides. */
  readonly exact: boolean
}

const TRUE: Compiled = { sql: 'true', exact: false }

/** `m.uid` within `set`, by range so open ranges such as `1:4294967295` are never expanded. */
export function inSet(set: UidSet, param: (v: unknown) => string): string {
  if (!set.ranges.length) return 'false'
  const lo = param(set.ranges.map((r) => r[0]))
  const hi = param(set.ranges.map((r) => r[1]))
  return `EXISTS (SELECT 1 FROM unnest(${lo}::int8[], ${hi}::int8[]) AS r(lo, hi) WHERE m.uid BETWEEN r.lo AND r.hi)`
}

/** The day number of a `YYYY-MM-DD` day, or null when the JS string comparison is not a day comparison. */
function dayNumber(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const ms = Date.parse(`${day}T00:00:00Z`)
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day) return null
  return ms / DAY_MS
}

/**
 * Translates a SearchQuery into SQL with the semantics of `matchesQuery`. Flags compare on `flags_lower`, which holds
 * JS `toLowerCase()` of each flag, so case folding is JavaScript's on both sides. A subtree that cannot be exact (text,
 * header, semantic, a malformed day) becomes `true` where that keeps a superset, and the caller verifies in JS.
 */
export function compileQuery(q: SearchQuery, params: unknown[], now: number): Compiled {
  const param = (v: unknown) => {
    params.push(v)
    return `$${params.length}`
  }
  const leaf = (sql: string): Compiled => ({ sql, exact: true })
  if ('op' in q) {
    if (q.op === 'not') {
      const sub = compileQuery(q.of, params, now)
      return sub.exact ? leaf(`NOT (${sub.sql})`) : TRUE
    }
    const subs = q.of.map((s) => compileQuery(s, params, now))
    if (!subs.length) return leaf(q.op === 'and' ? 'true' : 'false')
    return { sql: `(${subs.map((s) => s.sql).join(` ${q.op.toUpperCase()} `)})`, exact: subs.every((s) => s.exact) }
  }
  switch (q.key) {
    case 'all':
      return leaf('true')
    case 'uid':
      return leaf(inSet(q.set, param))
    case 'flag':
      return leaf(`${q.present ? '' : 'NOT '}(${param(q.flag.toLowerCase())} = ANY(m.flags_lower))`)
    case 'size': {
      const parts = ['true']
      if (q.larger !== undefined) parts.push(`m.size > ${param(q.larger)}::float8`)
      if (q.smaller !== undefined) parts.push(`m.size < ${param(q.smaller)}::float8`)
      return leaf(`(${parts.join(' AND ')})`)
    }
    case 'date': {
      const day = dayNumber(q.day)
      if (day === null) return TRUE
      const col =
        q.field === 'internalDate' ? 'm.internal_date' : q.field === 'saveDate' ? 'm.save_date' : 'm.sent_date'
      const cmp = q.cmp === 'before' ? '<' : q.cmp === 'on' ? '=' : '>='
      const d = `floor((${col} + ${param(q.tzOffsetMinutes * 60_000)}::float8) / ${DAY_MS})`
      return leaf(`COALESCE(${d} ${cmp} ${param(day)}::float8, false)`)
    }
    case 'age':
      return leaf(
        `(${param(now)}::float8 - m.internal_date) ${q.cmp === 'older' ? '>' : '<'} ${param(q.seconds * 1000)}::float8`,
      )
    case 'modseq':
      return leaf(`m.modseq >= ${param(q.min)}::int8`)
    case 'emailId':
      return leaf(`m.email_id = ${param(q.id)}`)
    case 'threadId':
      return leaf(`m.thread_id = ${param(q.id)}`)
    default:
      return TRUE
  }
}
