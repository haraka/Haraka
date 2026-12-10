import type { AccountId, MailboxId, MessageId, Modseq, Uid } from '@haraka/core'
import type { IndexBatch, Located, SearchIndex, TextQuery } from '../search.ts'
import { documentMatches, type SearchDocument, searchDocument } from '../search-text.ts'
import { uidsOf } from '../uidset.ts'

interface AccountIndex {
  watermark: Modseq
  readonly docs: Map<MessageId, SearchDocument>
  readonly places: Map<MailboxId, Map<Uid, MessageId>>
}

const PAGE = 500

/**
 * The reference `SearchIndex`: exact folded substring matching over every placed message. For tests, the conformance
 * kit and small single-node installs; memory grows with the mail.
 */
export function createMemorySearchIndex(): SearchIndex {
  const accounts = new Map<AccountId, AccountIndex>()
  const of = (account: AccountId): AccountIndex => {
    let a = accounts.get(account)
    if (!a) {
      a = { watermark: 0n, docs: new Map(), places: new Map() }
      accounts.set(account, a)
    }
    return a
  }
  const placed = (a: AccountIndex, id: MessageId) => {
    for (const box of a.places.values()) for (const held of box.values()) if (held === id) return true
    return false
  }
  const unplace = (box: Map<Uid, MessageId>, uids: Iterable<Uid>, touched: Set<MessageId>) => {
    for (const uid of uids) {
      const id = box.get(uid)
      if (id === undefined) continue
      box.delete(uid)
      touched.add(id)
    }
  }
  return {
    name: 'memory',
    capabilities: () => ({ substring: true, ranking: false, semantic: false, languages: [] }),
    narrows: (term) => term.value !== '',
    async apply(account, batch: IndexBatch) {
      const a = of(account)
      if (batch.since !== a.watermark) return a.watermark
      const touched = new Set<MessageId>()
      for (const p of batch.placements) {
        const box = a.places.get(p.mailbox) ?? new Map<Uid, MessageId>()
        a.places.set(p.mailbox, box)
        if (p.op === 'add') box.set(p.uid, p.id)
        else if (p.op === 'remove') unplace(box, uidsOf(p.uids), touched)
        else {
          unplace(box, [...box.keys()], touched)
          a.places.delete(p.mailbox)
        }
      }
      for (const d of batch.docs) {
        touched.add(d.id)
        if (!a.docs.has(d.id)) a.docs.set(d.id, searchDocument(d.text))
      }
      for (const id of touched) if (!placed(a, id)) a.docs.delete(id)
      a.watermark = batch.through
      return a.watermark
    },
    async *candidates(account, mailbox, q: TextQuery, signal) {
      const a = of(account)
      const boxes = [...a.places.keys()].filter((m) => mailbox === null || m === mailbox).sort()
      const matches = (doc: SearchDocument) =>
        q.op === 'and' ? q.terms.every((t) => documentMatches(doc, t)) : q.terms.some((t) => documentMatches(doc, t))
      let page: Located[] = []
      for (const box of boxes) {
        const held = a.places.get(box) as Map<Uid, MessageId>
        for (const uid of [...held.keys()].sort((x, y) => x - y)) {
          const doc = a.docs.get(held.get(uid) as MessageId)
          if (!doc || !matches(doc)) continue
          page.push({ mailbox: box, uid })
          if (page.length === PAGE) {
            signal?.throwIfAborted()
            yield page
            page = []
          }
        }
      }
      if (page.length) yield page
    },
    watermark: async (account) => of(account).watermark,
    async reset(account) {
      accounts.delete(account)
    },
    async close() {
      accounts.clear()
    },
  }
}
