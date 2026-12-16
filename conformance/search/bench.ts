import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AccountId, MailboxId, MessageId } from 'haraka/core'
import type { IndexedText } from '@haraka/message-index'
import { createFts5SearchIndex, startFts5Process } from '#suite/search-fts5/index'
import { BM25_IMAGE, createPostgresSearchIndex } from '@haraka/postgres/search'
import { createMemorySearchIndex, type Placement, type SearchIndex, type TextTerm } from 'haraka-suite/store'
import { startPostgres } from '../store/postgres.ts'
import { testImage } from '../lib/test-images.ts'

/** mulberry32: a small seeded PRNG, so every driver indexes the same corpus. */
export function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** English letter frequencies (per mille): words drawn from them have a realistic spread of trigrams. */
const LETTERS: readonly (readonly [string, number])[] = Object.entries({
  e: 127,
  t: 91,
  a: 82,
  o: 75,
  i: 70,
  n: 67,
  s: 63,
  h: 61,
  r: 60,
  d: 43,
  l: 40,
  c: 28,
  u: 28,
  m: 24,
  w: 24,
  f: 22,
  g: 20,
  y: 20,
  p: 19,
  b: 15,
  v: 10,
  k: 8,
  j: 2,
  x: 2,
  q: 1,
  z: 1,
})
/** Words of other scripts and with diacritics, mixed into the vocabulary at fixed ranks. */
const FOREIGN = ['straße', 'größe', 'café', 'naïve', 'İstanbul', 'οδός', 'привет', 'договор', '会議', '請求書', 'ÅSA']

function letter(rand: () => number): string {
  let x = rand() * 1000
  for (const [l, f] of LETTERS) {
    x -= f
    if (x < 0) return l
  }
  return 'e'
}

export interface Vocabulary {
  readonly words: readonly string[]
  /** Cumulative Zipf weights (s = 1.07), for sampling by rank. */
  readonly cumulative: Float64Array
}

export function vocabulary(size: number, seed = 1): Vocabulary {
  const rand = prng(seed)
  const words: string[] = []
  const seen = new Set<string>()
  while (words.length < size) {
    const n = 2 + Math.floor(rand() * 4) + Math.floor(rand() * 5)
    let w = ''
    for (let i = 0; i < n; i++) w += letter(rand)
    if (words.length % 997 === 500) w = `${FOREIGN[Math.floor(words.length / 997) % FOREIGN.length]}${w}`
    if (seen.has(w)) continue
    seen.add(w)
    words.push(w)
  }
  const cumulative = new Float64Array(size)
  let sum = 0
  for (let r = 0; r < size; r++) {
    sum += 1 / (r + 1) ** 1.07
    cumulative[r] = sum
  }
  return { words, cumulative }
}

function sample(v: Vocabulary, rand: () => number): string {
  const x = rand() * (v.cumulative.at(-1) as number)
  let lo = 0
  let hi = v.cumulative.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((v.cumulative[mid] as number) < x) lo = mid + 1
    else hi = mid
  }
  return v.words[lo] as string
}

export interface CorpusOptions {
  readonly messages: number
  /** Body length range in characters. */
  readonly body: readonly [number, number]
  readonly seed?: number
  readonly vocabulary?: Vocabulary
}

/** Deterministic message texts as the message index would hand them to the SearchIndex. */
export function* corpus(o: CorpusOptions): Generator<{ readonly id: MessageId; readonly text: IndexedText }> {
  const v = o.vocabulary ?? vocabulary(50_000)
  const rand = prng(o.seed ?? 7)
  const words = (n: number) => Array.from({ length: n }, () => sample(v, rand)).join(' ')
  for (let i = 0; i < o.messages; i++) {
    const subject = words(4 + Math.floor(rand() * 7))
    const from = `${words(2)} <user${Math.floor(rand() * 5000)}@example${Math.floor(rand() * 50)}.com>`
    const to = `user${Math.floor(rand() * 5000)}@example.org`
    const target = o.body[0] + Math.floor(rand() * (o.body[1] - o.body[0]))
    let body = ''
    while (body.length < target) body += `${words(8 + Math.floor(rand() * 12))}.\n`
    yield {
      id: `M${i}` as MessageId,
      text: {
        subject,
        from,
        to,
        cc: '',
        bcc: '',
        headers: [
          { name: 'From', value: from },
          { name: 'To', value: to },
          { name: 'Subject', value: subject },
          { name: 'Message-ID', value: `<m${i}.${seedTag(i)}@example.com>` },
        ],
        body,
        attachmentNames: [],
        languages: [],
        truncated: false,
      },
    }
  }
}

const seedTag = (i: number) => (i * 2654435761) % 1_000_003

export interface BenchQuery {
  readonly name: string
  readonly term: TextTerm
}

/** The fixed query set: by word frequency, by length, by field. */
export function benchQueries(v: Vocabulary): BenchQuery[] {
  const w = (rank: number) => v.words[Math.min(rank, v.words.length - 1)] as string
  return [
    { name: 'body common word', term: { field: 'body', value: w(0) } },
    { name: 'body rank-100 word', term: { field: 'body', value: w(100) } },
    { name: 'body rank-20000 word', term: { field: 'body', value: w(20_000) } },
    { name: 'body absent word', term: { field: 'body', value: 'zzqxvw' } },
    { name: 'body 3 chars', term: { field: 'body', value: 'ent' } },
    { name: 'body 10-char phrase', term: { field: 'body', value: `${w(3)} ${w(5)}`.slice(0, 10) } },
    { name: 'body non-latin', term: { field: 'body', value: 'привет' } },
    { name: 'subject rank-100 word', term: { field: 'subject', value: w(100) } },
    { name: 'from address', term: { field: 'from', value: 'user1234@' } },
    { name: 'text rank-5000 word', term: { field: 'text', value: w(5000) } },
  ]
}

export interface BenchOptions extends CorpusOptions {
  readonly batch?: number
  readonly repeat?: number
  readonly account?: AccountId
  /** Bytes on disk after indexing; omitted when the driver cannot tell. */
  readonly size?: () => Promise<number>
  readonly log?: (line: string) => void
}

export interface QueryResult {
  readonly name: string
  readonly hits: number
  readonly p50Ms: number
  readonly p95Ms: number
}

export interface BenchResult {
  readonly driver: string
  readonly messages: number
  readonly textBytes: number
  readonly applyMsgPerSec: number
  readonly sizeBytes: number | null
  readonly queries: readonly QueryResult[]
}

const quantile = (xs: readonly number[], q: number) => {
  const s = xs.toSorted((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] as number
}

/** Indexes the corpus in batches along a synthetic change log, then times every bench query. */
export async function benchIndex(index: SearchIndex, o: BenchOptions): Promise<BenchResult> {
  const account = o.account ?? ('bench' as AccountId)
  const batchSize = o.batch ?? 500
  const mailbox = 'INBOX' as MailboxId
  const v = o.vocabulary ?? vocabulary(50_000)
  const log = o.log ?? (() => {})
  await index.reset(account)
  let textBytes = 0
  let since = 0n
  let docs: { id: MessageId; text: IndexedText }[] = []
  let indexMs = 0
  const flush = async () => {
    const placements: Placement[] = docs.map((d, i) => ({
      op: 'add',
      mailbox,
      uid: Number(since) * batchSize + i + 1,
      id: d.id,
    }))
    const t = performance.now()
    since = await index.apply(account, { since, through: since + 1n, docs, placements })
    indexMs += performance.now() - t
    docs = []
    if (since % 100n === 0n) log(`[bench] ${index.name}: ${Number(since) * batchSize} indexed`)
  }
  for (const m of corpus({ ...o, vocabulary: v })) {
    textBytes += m.text.subject.length + m.text.body.length + m.text.from.length + m.text.to.length
    docs.push(m)
    if (docs.length === batchSize) await flush()
  }
  if (docs.length) await flush()
  const queries: QueryResult[] = []
  for (const q of benchQueries(v)) {
    if (!index.narrows(q.term)) {
      queries.push({ name: q.name, hits: -1, p50Ms: 0, p95Ms: 0 })
      continue
    }
    const times: number[] = []
    let hits = 0
    for (let r = 0; r < (o.repeat ?? 5); r++) {
      const t = performance.now()
      hits = 0
      for await (const page of index.candidates(account, mailbox, { op: 'and', terms: [q.term] })) hits += page.length
      times.push(performance.now() - t)
    }
    queries.push({ name: q.name, hits, p50Ms: quantile(times, 0.5), p95Ms: quantile(times, 0.95) })
  }
  return {
    driver: index.name,
    messages: o.messages,
    textBytes,
    applyMsgPerSec: Math.round((o.messages / indexMs) * 1000),
    sizeBytes: o.size ? await o.size() : null,
    queries,
  }
}

export function formatResult(r: BenchResult): string {
  const mb = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`
  const lines = [
    `${r.driver}: ${r.messages} messages, ${mb(r.textBytes)} text, ${r.applyMsgPerSec} msg/s, index ${r.sizeBytes === null ? 'n/a' : `${mb(r.sizeBytes)} (${(r.sizeBytes / r.textBytes).toFixed(2)}× text)`}`,
    '| query | hits | p50 ms | p95 ms |',
    '| --- | --- | --- | --- |',
    ...r.queries.map((q) =>
      q.hits < 0
        ? `| ${q.name} | not narrowed (scan) | | |`
        : `| ${q.name} | ${q.hits} | ${q.p50Ms.toFixed(1)} | ${q.p95Ms.toFixed(1)} |`,
    ),
  ]
  return lines.join('\n')
}

async function dirSize(dir: string): Promise<number> {
  let total = 0
  for (const e of await fs.promises.readdir(dir, { recursive: true, withFileTypes: true }))
    if (e.isFile()) total += (await fs.promises.stat(path.join(e.parentPath, e.name))).size
  return total
}

/** The drivers the CLI can bench: each opens an index and says how to measure its size. */
export async function openDriver(
  name: string,
  dir: string,
): Promise<{ index: SearchIndex; size?: () => Promise<number> }> {
  switch (name) {
    case 'memory':
      return { index: createMemorySearchIndex() }
    case 'fts5':
      return { index: createFts5SearchIndex({ dir }), size: () => dirSize(dir) }
    case 'fts5-process':
      return { index: startFts5Process({ dir }), size: () => dirSize(dir) }
    case 'postgres':
    case 'postgres-bm25': {
      // a throwaway server per run; the bm25 image is built from packages/storage/postgres/docker
      const bm25 = name === 'postgres-bm25'
      const server = await startPostgres(bm25 ? BM25_IMAGE : testImage('postgres:17'))
      const index = await createPostgresSearchIndex({
        connectionString: server.url,
        ranking: bm25 ? 'bm25' : 'tsvector',
      })
      const close = async () => {
        await index.close()
        await server.stop()
      }
      // the first query follows the bulk load: plan it with statistics, as autovacuum would have
      let analyzed: Promise<void> | undefined
      async function* candidates(...args: Parameters<SearchIndex['candidates']>) {
        analyzed ??= index.analyze()
        await analyzed
        yield* index.candidates(...args)
      }
      return { index: { ...index, candidates, close }, size: async () => (await index.sizes()).total }
    }
    default:
      throw new Error(`unknown driver ${name}`)
  }
}

export async function main(argv: readonly string[], out: (s: string) => void): Promise<BenchResult> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      driver: { type: 'string', default: 'fts5' },
      messages: { type: 'string', default: '10000' },
      body: { type: 'string', default: '1000-4000' },
      dir: { type: 'string' },
      json: { type: 'string' },
    },
  })
  const [lo, hi] = (values.body as string).split('-').map(Number) as [number, number]
  const dir = values.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'search-bench-'))
  const { index, size } = await openDriver(values.driver as string, dir)
  try {
    const result = await benchIndex(index, {
      messages: Number(values.messages),
      body: [lo, hi],
      ...(size ? { size } : {}),
      log: out,
    })
    out(formatResult(result))
    if (values.json) fs.writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`)
    return result
  } finally {
    await index.close()
    if (!values.dir) fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) await main(process.argv.slice(2), (s) => console.log(s))
