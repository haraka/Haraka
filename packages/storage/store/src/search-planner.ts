import type { AccountId, Cancellable, MailboxId, Uid } from '@haraka/core'
import type { MessageRow } from './core/tables.ts'
import type { AccountDriver } from './driver.ts'
import type { MessageMeta, MetaField, SearchQuery, UidSet } from './model.ts'
import { matchesQuery, needsIndex, queryKeys } from './query.ts'
import type { SearchIndex, TextTerm } from './search.ts'
import { exactTerm } from './search-text.ts'
import { uidSet } from './uidset.ts'

/** Candidate UIDs per mailbox. */
type Hits = Map<MailboxId, Set<Uid>>

interface Candidates {
  readonly hits: Hits
  /** The hits are exactly the node's matches among indexed messages. */
  readonly exact: boolean
}

interface TextPlan {
  readonly hits: Hits
  /** Exact nodes and their hits: verify replaces them by a UID set and need not read the stored text. */
  readonly exact: ReadonlyMap<SearchQuery, Hits>
}

const ROW_FIELDS = ['flags', 'modseq', 'internalDate', 'saveDate', 'size', 'blob', 'ids'] as const satisfies MetaField[]
const ROW_FIELDS_TEXT = [...ROW_FIELDS, 'index'] as const satisfies MetaField[]

/** Meta with every ROW_FIELDS field is a row for the query evaluator. */
const toRow = (m: MessageMeta): MessageRow => m as unknown as MessageRow

function termOf(q: SearchQuery): TextTerm | null {
  if ('op' in q) return null
  if (q.key === 'text') return { field: q.field, value: q.value }
  if (q.key === 'header') return { field: 'header', header: q.name, value: q.value }
  return null
}

function intersect(sets: readonly Hits[]): Hits {
  const [first, ...rest] = sets as [Hits, ...Hits[]]
  const out: Hits = new Map()
  for (const [box, uids] of first) {
    const kept = new Set([...uids].filter((u) => rest.every((s) => s.get(box)?.has(u))))
    if (kept.size) out.set(box, kept)
  }
  return out
}

function union(sets: readonly Hits[]): Hits {
  const out: Hits = new Map()
  for (const s of sets)
    for (const [box, uids] of s) {
      const held = out.get(box) ?? new Set<Uid>()
      for (const u of uids) held.add(u)
      out.set(box, held)
    }
  return out
}

async function planText(
  index: SearchIndex,
  account: AccountId,
  mailbox: MailboxId | null,
  query: SearchQuery,
  signal?: Cancellable,
): Promise<TextPlan | null> {
  const substring = index.capabilities().substring
  const exact = new Map<SearchQuery, Hits>()
  const visit = async (q: SearchQuery): Promise<Candidates | null> => {
    const term = termOf(q)
    let found: Candidates | null = null
    if (term) {
      if (!index.narrows(term)) return null
      const hits: Hits = new Map()
      for await (const page of index.candidates(account, mailbox, { op: 'and', terms: [term] }, signal))
        for (const { mailbox: box, uid } of page) {
          const held = hits.get(box) ?? new Set<Uid>()
          held.add(uid)
          hits.set(box, held)
        }
      found = { hits, exact: substring && exactTerm(term) }
    } else if ('op' in q && q.op === 'not') {
      // the complement is not a candidate set, but an exact inner node still spares verify the text
      await visit(q.of)
    } else if ('op' in q) {
      const subs: (Candidates | null)[] = []
      for (const s of q.of) subs.push(await visit(s))
      const known = subs.filter((s) => s !== null)
      const allKnown = known.length === subs.length
      if (q.op === 'and' && known.length)
        found = { hits: intersect(known.map((s) => s.hits)), exact: allKnown && known.every((s) => s.exact) }
      else if (q.op === 'or' && allKnown && known.length)
        found = { hits: union(known.map((s) => s.hits)), exact: known.every((s) => s.exact) }
    }
    if (found?.exact) exact.set(q, found.hits)
    return found
  }
  const top = await visit(query)
  return top && { hits: top.hits, exact }
}

/** The query with every exact node replaced by its hits in `mailbox`. */
function substitute(q: SearchQuery, exact: ReadonlyMap<SearchQuery, Hits>, mailbox: MailboxId): SearchQuery {
  const hits = exact.get(q)
  if (hits) return { key: 'uid', set: uidSet(hits.get(mailbox) ?? []) }
  if (!('op' in q)) return q
  if (q.op === 'not') return { op: 'not', of: substitute(q.of, exact, mailbox) }
  return { op: q.op, of: q.of.map((s) => substitute(s, exact, mailbox)) }
}

async function matching(
  d: AccountDriver,
  mailbox: MailboxId,
  uids: readonly Uid[],
  q: SearchQuery,
  now: number,
  signal?: Cancellable,
): Promise<Uid[]> {
  if (!uids.length) return []
  if ([...queryKeys(q)].every((k) => k === 'uid')) {
    // only UID sets left: the rows need not be read, only checked to still exist
    const existing = new Set(await d.uids(mailbox, signal))
    return uids.filter((uid) => existing.has(uid) && matchesQuery(q, { uid } as MessageRow, now))
  }
  const out: Uid[] = []
  const fields = needsIndex(q) ? ROW_FIELDS_TEXT : ROW_FIELDS
  for await (const page of d.meta(mailbox, uidSet(uids), fields, signal))
    for (const m of page) if (matchesQuery(q, toRow(m), now)) out.push(m.uid)
  return out
}

/**
 * IMAP SEARCH and JMAP text filters through the SearchIndex (08 §6.3): the index's candidates plus every message
 * changed above its watermark, verified against the query. Null when the index cannot narrow the query (no text
 * term, a text term only under OR with other keys, or terms the index does not narrow); the caller then evaluates
 * the query without it.
 */
export async function searchWithIndex(
  index: SearchIndex,
  d: AccountDriver,
  mailboxes: readonly MailboxId[],
  scope: MailboxId | null,
  query: SearchQuery,
  now: number,
  signal?: Cancellable,
): Promise<Map<MailboxId, UidSet> | null> {
  // read before the candidates: anything the index applies meanwhile is then covered twice, never missed
  const watermark = await index.watermark(d.account, signal)
  const plan = await planText(index, d.account, scope, query, signal)
  if (!plan) return null
  const out = new Map<MailboxId, UidSet>()
  for (const mailbox of mailboxes) {
    const recent = new Set<Uid>()
    for await (const page of d.changedUids(mailbox, watermark, signal)) for (const u of page) recent.add(u)
    const indexed = [...(plan.hits.get(mailbox) ?? [])].filter((u) => !recent.has(u)).sort((a, b) => a - b)
    const found = [
      ...(await matching(d, mailbox, [...recent], query, now, signal)),
      ...(await matching(d, mailbox, indexed, substitute(query, plan.exact, mailbox), now, signal)),
    ]
    out.set(mailbox, uidSet(found))
  }
  return out
}
