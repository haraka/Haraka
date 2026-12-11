import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import type { AccountId, MailboxId, MessageId } from 'haraka/core'
import { type IndexedText, messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createMemoryBlobStore,
  createMemoryDriver,
  createSearchIndexer,
  documentMatches,
  exactTerm,
  type Flag,
  type Located,
  type SearchIndex,
  type SearchQuery,
  type StoreService,
  searchDocument,
  type TextTerm,
  uidSet,
  uidsOf,
} from 'haraka-suite/store'
import { boxId, input, ORIGIN, service } from '../store/kit.ts'
import { CORPUS, CORPUS_QUERIES, corpusMessage } from './corpus.ts'

export interface SearchIndexHarness {
  readonly name: string
  /** A fresh index; the kit closes it. Accounts are unique per test, so one backing database may be shared. */
  create(): Promise<SearchIndex>
  /** fast-check runs per property (PROPERTY_RUNS overrides). */
  readonly runs?: number
}

export const account = (): AccountId => `acct-${randomBytes(4).toString('hex')}` as AccountId
const MB = (n: number) => `mb${n}` as MailboxId
const ID = (n: number | string) => `E${n}` as MessageId

export function indexedText(t: Partial<IndexedText> = {}): IndexedText {
  return {
    subject: '',
    from: '',
    to: '',
    cc: '',
    bcc: '',
    headers: [],
    body: '',
    attachmentNames: [],
    languages: [],
    truncated: false,
    ...t,
  }
}

async function located(
  index: SearchIndex,
  acct: AccountId,
  mailbox: MailboxId | null,
  terms: TextTerm[],
  op: 'and' | 'or' = 'and',
) {
  const out: Located[] = []
  for await (const page of index.candidates(acct, mailbox, { op, terms })) out.push(...page)
  return out
}

const uidsIn = async (index: SearchIndex, acct: AccountId, mailbox: MailboxId, term: TextTerm) =>
  (await located(index, acct, mailbox, [term])).map((l) => l.uid)

/** Words mixing scripts and the case-folding traps (ß, İ, final sigma, combining marks). */
export const WORDS = [
  'Grüße',
  'straße',
  'STRASSE',
  'İstanbul',
  'ΟΔΟΣ',
  'naïve',
  'cafe\u0301',
  '日本語テキスト',
  'emoji😀ok',
  'Invoice-2026',
  'plain',
  'ab',
  'x',
  'Ünïcödé',
] as const

export function searchIndexTests(h: SearchIndexHarness): void {
  const runs = Number(process.env.PROPERTY_RUNS ?? h.runs ?? 25)
  const withIndex = async (fn: (index: SearchIndex) => Promise<void>) => {
    const index = await h.create()
    try {
      await fn(index)
    } finally {
      await index.close()
    }
  }

  describe(`SearchIndex conformance: ${h.name}`, () => {
    it('starts at watermark 0 and applies a batch only from its watermark', () =>
      withIndex(async (index) => {
        const a = account()
        assert.equal(await index.watermark(a), 0n)
        const docs = [{ id: ID(1), text: indexedText({ subject: 'hello world' }) }]
        const placements = [{ op: 'add', mailbox: MB(1), uid: 1, id: ID(1) }] as const
        assert.equal(await index.apply(a, { since: 0n, through: 5n, docs, placements }), 5n)
        assert.equal(await index.apply(a, { since: 3n, through: 9n, docs: [], placements: [] }), 5n)
        assert.equal(await index.watermark(a), 5n)
        assert.deepEqual(await uidsIn(index, a, MB(1), { field: 'subject', value: 'world' }), [1])
        // the same step again is a no-op, so a lost race never double-applies
        assert.equal(await index.apply(a, { since: 0n, through: 5n, docs, placements: [] }), 5n)
        assert.equal(await index.watermark(account()), 0n)
      }))

    it('matches folded substrings per field', () =>
      withIndex(async (index) => {
        const a = account()
        const text = indexedText({
          subject: 'Grüße aus der STRASSE',
          from: 'Ann Example <ann@example.org>',
          to: 'Bob <bob@example.net>',
          cc: 'carol@example.com',
          bcc: 'dave@example.com',
          headers: [
            { name: 'Subject', value: 'Grüße aus der STRASSE' },
            { name: 'X-Tag', value: 'Invoice-2026' },
          ],
          body: 'Das ist ein naïve Text über İstanbul und ΟΔΟΣ.',
        })
        await index.apply(a, {
          since: 0n,
          through: 1n,
          docs: [{ id: ID(1), text }],
          placements: [{ op: 'add', mailbox: MB(1), uid: 7, id: ID(1) }],
        })
        const hit: TextTerm[] = [
          { field: 'subject', value: 'grüße' },
          { field: 'subject', value: 'strasse' },
          { field: 'from', value: 'ANN@EXAMPLE' },
          { field: 'to', value: 'bob@' },
          { field: 'cc', value: 'carol' },
          { field: 'bcc', value: 'dave' },
          { field: 'body', value: 'NAÏVE TEXT' },
          { field: 'body', value: 'οδος' },
          { field: 'text', value: 'invoice-2026' },
          { field: 'text', value: 'über' },
          { field: 'header', header: 'X-Tag', value: 'voice' },
        ]
        for (const term of hit) assert.deepEqual(await uidsIn(index, a, MB(1), term), [7], JSON.stringify(term))
        const miss: TextTerm[] = [
          { field: 'subject', value: 'naïve' },
          { field: 'from', value: 'bob@' },
          { field: 'body', value: 'grüße aus' },
          { field: 'body', value: 'Textüber' },
          { field: 'text', value: 'nowhere' },
        ]
        for (const term of miss) {
          if (!index.narrows(term)) continue
          assert.deepEqual(await uidsIn(index, a, MB(1), term), [], JSON.stringify(term))
        }
        assert.deepEqual(
          (
            await located(index, a, MB(1), [
              { field: 'subject', value: 'grüße' },
              { field: 'body', value: 'nowhere' },
            ])
          ).length,
          0,
        )
        assert.deepEqual(
          (
            await located(
              index,
              a,
              MB(1),
              [
                { field: 'subject', value: 'nowhere' },
                { field: 'body', value: 'naïve' },
              ],
              'or',
            )
          ).map((l) => l.uid),
          [7],
        )
      }))

    it('keeps text while a place holds it and drops it with the last place', () =>
      withIndex(async (index) => {
        const a = account()
        const text = indexedText({ body: 'shared quarterly report' })
        await index.apply(a, {
          since: 0n,
          through: 1n,
          docs: [{ id: ID(1), text }],
          placements: [
            { op: 'add', mailbox: MB(1), uid: 1, id: ID(1) },
            { op: 'add', mailbox: MB(2), uid: 4, id: ID(1) },
            // an add without text: expunged before the indexer read it
            { op: 'add', mailbox: MB(2), uid: 5, id: ID(9) },
          ],
        })
        const term: TextTerm = { field: 'body', value: 'quarterly' }
        assert.deepEqual(await located(index, a, null, [term]), [
          { mailbox: MB(1), uid: 1 },
          { mailbox: MB(2), uid: 4 },
        ])
        await index.apply(a, {
          since: 1n,
          through: 2n,
          docs: [],
          placements: [{ op: 'remove', mailbox: MB(1), uids: uidSet([1, 2]) }],
        })
        assert.deepEqual(await located(index, a, null, [term]), [{ mailbox: MB(2), uid: 4 }])
        await index.apply(a, { since: 2n, through: 3n, docs: [], placements: [{ op: 'drop', mailbox: MB(2) }] })
        assert.deepEqual(await located(index, a, null, [term]), [])
        // the text went with its last place: a new place without text finds nothing
        await index.apply(a, {
          since: 3n,
          through: 4n,
          docs: [],
          placements: [{ op: 'add', mailbox: MB(3), uid: 1, id: ID(1) }],
        })
        assert.deepEqual(await located(index, a, null, [term]), [])
        await index.apply(a, { since: 4n, through: 5n, docs: [{ id: ID(1), text }], placements: [] })
        assert.deepEqual(await located(index, a, null, [term]), [{ mailbox: MB(3), uid: 1 }])
        // a MOVE within one batch: the old place goes before the new one comes, the text stays
        await index.apply(a, {
          since: 5n,
          through: 6n,
          docs: [{ id: ID(1), text }],
          placements: [
            { op: 'remove', mailbox: MB(3), uids: uidSet([1]) },
            { op: 'add', mailbox: MB(3), uid: 2, id: ID(1) },
          ],
        })
        assert.deepEqual(await located(index, a, null, [term]), [{ mailbox: MB(3), uid: 2 }])
        // text for an id that has no place after the batch is not kept
        await index.apply(a, {
          since: 6n,
          through: 7n,
          docs: [{ id: ID(2), text }],
          placements: [{ op: 'remove', mailbox: MB(3), uids: uidSet([2]) }],
        })
        await index.apply(a, {
          since: 7n,
          through: 8n,
          docs: [],
          placements: [{ op: 'add', mailbox: MB(4), uid: 1, id: ID(2) }],
        })
        assert.deepEqual(await located(index, a, null, [term]), [])
        await index.reset(a)
        assert.equal(await index.watermark(a), 0n)
        assert.deepEqual(await located(index, a, null, [term]), [])
      }))

    it('pages candidates in mailbox and UID order', () =>
      withIndex(async (index) => {
        const a = account()
        const n = 1200
        const docs = Array.from({ length: n }, (_, i) => ({ id: ID(i), text: indexedText({ subject: `needle ${i}` }) }))
        const placements = docs.map((d, i) => ({ op: 'add' as const, mailbox: MB(i % 2), uid: n - i, id: d.id }))
        await index.apply(a, { since: 0n, through: 1n, docs, placements })
        const pages: number[] = []
        const all: Located[] = []
        for await (const page of index.candidates(a, null, {
          op: 'and',
          terms: [{ field: 'subject', value: 'needle' }],
        })) {
          pages.push(page.length)
          all.push(...page)
        }
        assert.ok(pages.length > 1, `one page of ${n}`)
        const sorted = all.toSorted((x, y) => (x.mailbox < y.mailbox ? -1 : x.mailbox > y.mailbox ? 1 : x.uid - y.uid))
        assert.deepEqual(all, sorted)
        assert.equal(all.length, n)
        assert.equal((await uidsIn(index, a, MB(1), { field: 'subject', value: 'needle' })).length, n / 2)
      }))

    it('returns a superset of the matches, exact when it says so', () =>
      withIndex(async (index) => {
        const exactIndex = index.capabilities().substring
        const word = fc.constantFrom(...WORDS)
        const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((w) => w.join(' '))
        const doc = fc.record({ subject: phrase, from: phrase, body: phrase })
        const fields = ['subject', 'from', 'body', 'text'] as const
        await fc.assert(
          fc.asyncProperty(
            fc.array(doc, { minLength: 1, maxLength: 8 }),
            fc.constantFrom(...fields),
            word,
            fc.nat(5),
            fc.integer({ min: 1, max: 6 }),
            fc.boolean(),
            async (texts, field, w, start, len, upper) => {
              const a = account()
              const docs = texts.map((t, i) => ({
                id: ID(i),
                text: indexedText({ ...t, headers: [{ name: 'Subject', value: t.subject }] }),
              }))
              await index.apply(a, {
                since: 0n,
                through: 1n,
                docs,
                placements: docs.map((d, i) => ({ op: 'add' as const, mailbox: MB(0), uid: i + 1, id: d.id })),
              })
              const cut = [...w].slice(start, start + len).join('') || w
              const term: TextTerm = { field, value: upper ? cut.toUpperCase() : cut }
              if (!index.narrows(term)) return
              const want = docs.flatMap((d, i) => (documentMatches(searchDocument(d.text), term) ? [i + 1] : []))
              const got = await uidsIn(index, a, MB(0), term)
              if (exactIndex && exactTerm(term)) assert.deepEqual(got, want)
              else for (const u of want) assert.ok(got.includes(u), `missed ${u} for ${JSON.stringify(term)}`)
              await index.reset(a)
            },
          ),
          { numRuns: runs },
        )
      }))

    it('finds the charset and encoded-word corpus through the store', () =>
      withIndex(async (index) => {
        const { store, catchUp, close } = await storeWith(index, true)
        try {
          const inbox = await boxId(store, 'INBOX')
          for (const m of CORPUS) await store.append(inbox, [await input(store, corpusMessage(m))], ORIGIN)
          // half the corpus before the indexer, half after: both halves must be found
          await catchUp()
          const archive = await boxId(store, 'Archive')
          for (const m of CORPUS) await store.append(archive, [await input(store, corpusMessage(m))], ORIGIN)
          for (const [query, expected] of CORPUS_QUERIES) {
            for (const box of [inbox, archive])
              assert.deepEqual([...uidsOf(await store.search(box, query))], expected, JSON.stringify(query))
          }
          await catchUp()
          for (const [query, expected] of CORPUS_QUERIES)
            assert.deepEqual([...uidsOf(await store.search(archive, query))], expected, JSON.stringify(query))
        } finally {
          await close()
        }
      }))

    it('gives the same SEARCH results as the store without an index, at any index lag', () =>
      withIndex(async (index) => differential(index, runs)))
  })
}

/** A memory store over `index`, indexing only when the test says (`catchUp`). */
async function storeWith(index: SearchIndex, manual: boolean) {
  const driver = createMemoryDriver()
  const blobs = createMemoryBlobStore()
  const acct = account()
  const svc: StoreService = service(
    { driver, blobs },
    { indexer: messageIndexer, search: index, indexInBackground: !manual },
  )
  const oracle: StoreService = service({ driver, blobs }, { indexer: messageIndexer })
  await svc.ensureAccount(acct)
  const store = await svc.open(acct)
  await store.createMailbox('Work', {}, ORIGIN)
  const plain = await oracle.open(acct)
  const indexer = createSearchIndexer({ driver, index })
  return {
    driver,
    acct,
    store,
    plain,
    catchUp: () => indexer.catchUp(acct),
    async close() {
      await indexer.close()
      await store.close()
      await plain.close()
      await svc.close()
      await oracle.close()
    },
  }
}

type Op =
  | { readonly op: 'append'; readonly box: number; readonly words: number[]; readonly flagged: boolean }
  | { readonly op: 'copy'; readonly box: number; readonly to: number; readonly pick: number; readonly move: boolean }
  | { readonly op: 'flag'; readonly box: number; readonly pick: number }
  | { readonly op: 'expunge'; readonly box: number; readonly pick: number }
  | { readonly op: 'recreate'; readonly box: number }
  | { readonly op: 'index' }
  | { readonly op: 'trim' }

const BOXES = ['INBOX', 'Archive', 'Work']

function body(words: readonly number[]): { subject: string; text: string } {
  const w = words.map((i) => WORDS[i % WORDS.length] as string)
  return { subject: w.slice(0, 2).join(' '), text: w.join(' ') }
}

const leaf = (words: readonly string[]): fc.Arbitrary<SearchQuery> =>
  fc.oneof(
    fc
      .record({
        field: fc.constantFrom('subject', 'from', 'to', 'body', 'text' as const),
        word: fc.constantFrom(...words),
        start: fc.nat(4),
        len: fc.integer({ min: 1, max: 5 }),
        upper: fc.boolean(),
      })
      .map(({ field, word, start, len, upper }) => {
        const cut = [...word].slice(start, start + len).join('') || word
        return { key: 'text', field, value: upper ? cut.toUpperCase() : cut } as SearchQuery
      }),
    fc
      .record({ name: fc.constantFrom('Subject', 'X-Words'), word: fc.constantFrom(...words) })
      .map(({ name, word }) => ({ key: 'header', name, value: word.slice(1, 4) }) as SearchQuery),
    fc.constant({ key: 'flag', flag: '\\Flagged', present: true } as SearchQuery),
  )

function query(words: readonly string[]): fc.Arbitrary<SearchQuery> {
  const l = leaf(words)
  return fc.oneof(
    { weight: 3, arbitrary: l },
    fc.array(l, { minLength: 2, maxLength: 3 }).map((of) => ({ op: 'and', of }) as SearchQuery),
    fc.array(l, { minLength: 2, maxLength: 3 }).map((of) => ({ op: 'or', of }) as SearchQuery),
    fc.tuple(l, l).map(([x, y]) => ({ op: 'and', of: [x, { op: 'not', of: y }] }) as SearchQuery),
  )
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      op: fc.constant('append' as const),
      box: fc.nat(2),
      words: fc.array(fc.nat(WORDS.length - 1), { minLength: 1, maxLength: 5 }),
      flagged: fc.boolean(),
    }),
  },
  fc.record({ op: fc.constant('copy' as const), box: fc.nat(2), to: fc.nat(2), pick: fc.nat(9), move: fc.boolean() }),
  fc.record({ op: fc.constant('flag' as const), box: fc.nat(2), pick: fc.nat(9) }),
  fc.record({ op: fc.constant('expunge' as const), box: fc.nat(2), pick: fc.nat(9) }),
  fc.record({ op: fc.constant('recreate' as const), box: fc.integer({ min: 1, max: 2 }) }),
  { weight: 2, arbitrary: fc.constant({ op: 'index' as const }) },
  fc.constant({ op: 'trim' as const }),
)

async function pickUid(store: AccountStore, mailbox: MailboxId, n: number) {
  const { uids } = await store.select(mailbox, {})
  return uids.length ? (uids[n % uids.length] as number) : null
}

async function run(s: Awaited<ReturnType<typeof storeWith>>, op: Op): Promise<void> {
  const box = async (n: number) => boxId(s.store, BOXES[n] as string)
  switch (op.op) {
    case 'append': {
      const { subject, text } = body(op.words)
      const raw = `From: ${subject} <from@example.com>\r\nTo: ${text}\r\nSubject: ${subject}\r\nX-Words: ${text}\r\n\r\n${text}\r\n`
      const flags: Flag[] = op.flagged ? ['\\Flagged'] : []
      await s.store.append(await box(op.box), [await input(s.store, raw, flags)], ORIGIN)
      return
    }
    case 'copy': {
      const from = await box(op.box)
      const uid = await pickUid(s.store, from, op.pick)
      if (uid !== null) await s.store.copy(from, uidSet([uid]), await box(op.to), op.move, ORIGIN)
      return
    }
    case 'flag': {
      const mb = await box(op.box)
      const uid = await pickUid(s.store, mb, op.pick)
      if (uid !== null) await s.store.store(mb, uidSet([uid]), { op: 'add', flags: ['\\Flagged'] }, null, ORIGIN)
      return
    }
    case 'expunge': {
      const mb = await box(op.box)
      const uid = await pickUid(s.store, mb, op.pick)
      if (uid === null) return
      await s.store.store(mb, uidSet([uid]), { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      await s.store.expunge(mb, uidSet([uid]), ORIGIN)
      return
    }
    case 'recreate': {
      const name = BOXES[op.box] as string
      await s.store.deleteMailbox(await box(op.box), ORIGIN)
      await s.store.createMailbox(name, {}, ORIGIN)
      return
    }
    case 'index':
      await s.catchUp()
      return
    case 'trim': {
      const d = await s.driver.open(s.acct)
      await d.trimTombstones((await d.highestModseq()) + 1n)
      await d.close()
    }
  }
}

async function differential(index: SearchIndex, runs: number): Promise<void> {
  const words = WORDS.map((w) => w)
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(opArb, query(words), fc.nat(2)), { minLength: 1, maxLength: 25 }),
      async (steps) => {
        const s = await storeWith(index, true)
        try {
          for (const [op, q, b] of steps) {
            await run(s, op)
            const mailbox = await boxId(s.store, BOXES[b] as string)
            const got = [...uidsOf(await s.store.search(mailbox, q))]
            const want = [...uidsOf(await s.plain.search(mailbox, q))]
            assert.deepEqual(got, want, `${JSON.stringify(q)} after ${op.op}`)
            const across = await s.store.searchAccount(null, q)
            const plain = await s.plain.searchAccount(null, q)
            assert.deepEqual(
              across.map((r) => [r.mailbox, [...uidsOf(r.uids)]]),
              plain.map((r) => [r.mailbox, [...uidsOf(r.uids)]]),
            )
          }
        } finally {
          await s.close()
        }
      },
    ),
    { numRuns: runs },
  )
}
