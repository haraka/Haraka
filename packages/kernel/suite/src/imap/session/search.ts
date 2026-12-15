import type { Flag, SearchQuery } from '#store'
import type { MessageId, ThreadId, Uid } from 'haraka/core'
import type { SearchKey, SequenceSet } from '../ast.ts'
import { resolveRanges, resolveSet } from './resolve.ts'
import { sortedUidSet, type View } from './view.ts'

export const SEARCH_CHARSETS = ['US-ASCII', 'UTF-8'] as const

/** A SEARCH key the store cannot answer (RFC 5466 FILTER): a tagged NO. */
export class UnsupportedKey extends Error {}

/** A key that needs a selected mailbox, in a search of other mailboxes (RFC 7377 §2.2): a tagged BAD. */
export class SearchRefused extends Error {}

const FLAG_KEYS: Readonly<Record<string, readonly [Flag, boolean]>> = {
  ANSWERED: ['\\Answered', true],
  DELETED: ['\\Deleted', true],
  DRAFT: ['\\Draft', true],
  FLAGGED: ['\\Flagged', true],
  SEEN: ['\\Seen', true],
  UNANSWERED: ['\\Answered', false],
  UNDELETED: ['\\Deleted', false],
  UNDRAFT: ['\\Draft', false],
  UNFLAGGED: ['\\Flagged', false],
  UNSEEN: ['\\Seen', false],
}

const TEXT_KEYS = {
  BCC: 'bcc',
  BODY: 'body',
  CC: 'cc',
  FROM: 'from',
  SUBJECT: 'subject',
  TEXT: 'text',
  TO: 'to',
} as const

const DATE_KEYS = {
  BEFORE: ['internalDate', 'before'],
  ON: ['internalDate', 'on'],
  SINCE: ['internalDate', 'since'],
  SENTBEFORE: ['sentDate', 'before'],
  SENTON: ['sentDate', 'on'],
  SENTSINCE: ['sentDate', 'since'],
  SAVEDBEFORE: ['saveDate', 'before'],
  SAVEDON: ['saveDate', 'on'],
  SAVEDSINCE: ['saveDate', 'since'],
} as const

export interface SearchContext {
  /** Null for MULTISEARCH over mailboxes that are not selected: sequence numbers, `$` and `\Recent` are refused. */
  readonly view: View | null
  readonly saved: readonly Uid[] | null
}

const needsView = (ctx: SearchContext): View => {
  if (!ctx.view) throw new SearchRefused('Sequence numbers, $ and RECENT need the selected mailbox')
  return ctx.view
}

/** A UID set as sent: `*` is the highest UID there can be, since no view resolves it. */
function rawUids(set: SequenceSet, ctx: SearchContext): SearchQuery {
  if (set.type === 'saved') return uids(resolveSet(set, true, needsView(ctx), ctx.saved, false))
  const ranges = set.ranges
    .map(([a, b]): [number, number] => {
      const x = a === '*' ? 0xffff_ffff : a
      const y = b === '*' ? 0xffff_ffff : b
      return [Math.min(x, y), Math.max(x, y)]
    })
    .sort((p, q) => p[0] - q[0])
  const out: [number, number][] = []
  for (const [a, b] of ranges) {
    const last = out.at(-1)
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return { key: 'uid', set: { ranges: out } }
}

const uids = (list: readonly Uid[]): SearchQuery => ({ key: 'uid', set: sortedUidSet(list) })

/**
 * IMAP SEARCH keys to the store query (08 §6.3). Sequence sets and `$` become UID sets against the view; `\Recent`
 * keys use the view's recent set. Dates compare in UTC, the zone INTERNALDATE is reported in.
 */
export function compileSearch(key: SearchKey, ctx: SearchContext): SearchQuery {
  switch (key.key) {
    case 'AND':
      return { op: 'and', of: key.of.map((k) => compileSearch(k, ctx)) }
    case 'OR':
      return { op: 'or', of: key.of.map((k) => compileSearch(k, ctx)) }
    case 'NOT':
      return { op: 'not', of: compileSearch(key.of, ctx) }
    case 'ALL':
    case 'SAVEDATESUPPORTED':
      return { key: 'all' }
    case 'SEQ':
    case 'UID': {
      const uid = key.key === 'UID'
      const view = uid ? ctx.view : needsView(ctx)
      if (!view) return rawUids(key.set, ctx)
      if (key.set.type === 'saved') return uids(resolveSet(key.set, uid, view, ctx.saved, false))
      return { key: 'uid', set: resolveRanges(key.set, uid, view) }
    }
    case 'RECENT':
      return uids(needsView(ctx).recentUids())
    case 'NEW':
      return { op: 'and', of: [compileSearch({ key: 'RECENT' }, ctx), { key: 'flag', flag: '\\Seen', present: false }] }
    case 'OLD':
      return { op: 'not', of: compileSearch({ key: 'RECENT' }, ctx) }
    case 'KEYWORD':
    case 'UNKEYWORD':
      return { key: 'flag', flag: key.flag, present: key.key === 'KEYWORD' }
    case 'BCC':
    case 'BODY':
    case 'CC':
    case 'FROM':
    case 'SUBJECT':
    case 'TEXT':
    case 'TO':
      return { key: 'text', field: TEXT_KEYS[key.key], value: key.value }
    case 'HEADER':
      return { key: 'header', name: key.name, value: key.value }
    case 'LARGER':
      return { key: 'size', larger: key.size }
    case 'SMALLER':
      return { key: 'size', smaller: key.size }
    case 'OLDER':
    case 'YOUNGER':
      return { key: 'age', cmp: key.key === 'OLDER' ? 'older' : 'younger', seconds: key.seconds }
    case 'MODSEQ':
      return { key: 'modseq', min: key.modseq, ...(key.entry ? { entry: key.entry } : {}) }
    case 'EMAILID':
      return { key: 'emailId', id: key.id as MessageId }
    case 'THREADID':
      return { key: 'threadId', id: key.id as ThreadId }
    case 'FILTER':
      throw new UnsupportedKey(`Unknown filter ${key.name}`)
    default: {
      if (key.key in FLAG_KEYS) {
        const [flag, present] = FLAG_KEYS[key.key] as readonly [Flag, boolean]
        return { key: 'flag', flag, present }
      }
      const [field, cmp] = DATE_KEYS[key.key as keyof typeof DATE_KEYS]
      return { key: 'date', field, cmp, day: (key as { date: string }).date, tzOffsetMinutes: 0 }
    }
  }
}

/** Whether a query uses MODSEQ: then SEARCH reports the highest MODSEQ of the matches (RFC 7162 §3.1.5). */
export function usesModseq(key: SearchKey): boolean {
  if (key.key === 'MODSEQ') return true
  if (key.key === 'AND' || key.key === 'OR') return key.of.some(usesModseq)
  if (key.key === 'NOT') return usesModseq(key.of)
  return false
}
