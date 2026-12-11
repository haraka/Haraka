import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AccountId, MailboxId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { createFts5SearchIndex, startFts5Process } from '#suite/search-fts5/index'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createSearchIndexer,
  createStoreService,
  type SearchIndex,
  type SearchQuery,
  uidCount,
} from 'haraka-suite/store'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import { corpus, vocabulary } from './bench.ts'

export type StoreBenchMode = 'none' | 'fts5' | 'fts5-process'

export interface StoreBenchOptions {
  readonly mode: StoreBenchMode
  readonly messages: number
  readonly body: readonly [number, number]
  readonly dir: string
  /** Concurrent appenders (LMTP sessions). */
  readonly writers?: number
  readonly log?: (line: string) => void
}

export interface StoreBenchResult {
  readonly mode: StoreBenchMode
  readonly messages: number
  /** APPEND msg/s with indexing running behind (the delivery-time cost). */
  readonly appendMsgPerSec: number
  /** How long the index took to reach the last commit after the appends finished. */
  readonly catchUpMs: number
  readonly searches: readonly { readonly name: string; readonly hits: number; readonly ms: number }[]
}

function raw(m: ReturnType<typeof corpus> extends Generator<infer T> ? T : never): string {
  const t = m.text
  return `From: ${t.from}\r\nTo: ${t.to}\r\nSubject: ${t.subject}\r\nMessage-ID: <${m.id}@bench>\r\nDate: Mon, 02 Mar 2026 10:00:00 +0000\r\n\r\n${t.body.replaceAll('\n', '\r\n')}`
}

async function append(store: AccountStore, mailbox: MailboxId, text: string) {
  const w = store.blobWriter()
  await w.write(Buffer.from(text))
  const blob = await w.commit()
  await store.append(mailbox, [{ blob, flags: [], internalDate: Date.now() }], { protocol: 'deliver', session: null })
}

/**
 * The whole path: messages appended to store-sqlite while the service indexes in the background, then IMAP SEARCH
 * through the planner. `none` is the store without a SearchIndex (the driver scans every message's index).
 */
export async function benchStore(o: StoreBenchOptions): Promise<StoreBenchResult> {
  const log = o.log ?? (() => {})
  const driver = createSqliteDriver({ dir: path.join(o.dir, 'store') })
  const index: SearchIndex | undefined =
    o.mode === 'fts5'
      ? createFts5SearchIndex({ dir: path.join(o.dir, 'fts') })
      : o.mode === 'fts5-process'
        ? startFts5Process({ dir: path.join(o.dir, 'fts') })
        : undefined
  const svc = createStoreService({
    driver,
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...(index ? { search: index } : {}),
  })
  const account = 'bench' as AccountId
  await svc.ensureAccount(account)
  const store = await svc.open(account)
  const inbox = (await store.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
  const v = vocabulary(50_000)
  const messages = corpus({ messages: o.messages, body: o.body, vocabulary: v })
  const t0 = performance.now()
  let done = 0
  await Promise.all(
    Array.from({ length: o.writers ?? 8 }, async () => {
      for (let next = messages.next(); !next.done; next = messages.next()) {
        await append(store, inbox, raw(next.value))
        if (++done % 10_000 === 0) log(`[bench] ${o.mode}: ${done} appended`)
      }
    }),
  )
  const appendMs = performance.now() - t0
  const t1 = performance.now()
  if (index) {
    await createSearchIndexer({ driver, index }).catchUp(account)
  }
  const catchUpMs = performance.now() - t1
  const w = (rank: number) => v.words[rank] as string
  const queries: [string, SearchQuery][] = [
    ['BODY rank-20000 word', { key: 'text', field: 'body', value: w(20_000) }],
    ['BODY rank-100 word', { key: 'text', field: 'body', value: w(100) }],
    ['SUBJECT rank-100 word', { key: 'text', field: 'subject', value: w(100) }],
    ['FROM address', { key: 'text', field: 'from', value: 'user1234@' }],
    ['TEXT rank-5000 word', { key: 'text', field: 'text', value: w(5000) }],
    ['HEADER Message-ID', { key: 'header', name: 'Message-ID', value: '<M77@bench>' }],
    [
      'BODY rare AND UNSEEN',
      {
        op: 'and',
        of: [
          { key: 'text', field: 'body', value: w(20_000) },
          { key: 'flag', flag: '\\Seen', present: false },
        ],
      },
    ],
  ]
  const searches: { name: string; hits: number; ms: number }[] = []
  for (const [name, q] of queries) {
    const t = performance.now()
    const hits = uidCount(await store.search(inbox, q))
    searches.push({ name, hits, ms: performance.now() - t })
  }
  await store.close()
  await svc.close()
  await index?.close()
  await driver.close()
  return {
    mode: o.mode,
    messages: o.messages,
    appendMsgPerSec: Math.round((o.messages / appendMs) * 1000),
    catchUpMs: Math.round(catchUpMs),
    searches,
  }
}

export function formatStoreResult(r: StoreBenchResult): string {
  return [
    `${r.mode}: ${r.messages} messages, APPEND ${r.appendMsgPerSec} msg/s, index caught up ${r.catchUpMs} ms after the last commit`,
    '| SEARCH | hits | ms |',
    '| --- | --- | --- |',
    ...r.searches.map((s) => `| ${s.name} | ${s.hits} | ${s.ms.toFixed(1)} |`),
  ].join('\n')
}

export async function main(argv: readonly string[], out: (s: string) => void): Promise<StoreBenchResult[]> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      modes: { type: 'string', default: 'none,fts5,fts5-process' },
      messages: { type: 'string', default: '5000' },
      body: { type: 'string', default: '1000-4000' },
      writers: { type: 'string', default: '8' },
      json: { type: 'string' },
    },
  })
  const [lo, hi] = (values.body as string).split('-').map(Number) as [number, number]
  const results: StoreBenchResult[] = []
  for (const mode of (values.modes as string).split(',') as StoreBenchMode[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-store-bench-'))
    try {
      const r = await benchStore({
        mode,
        messages: Number(values.messages),
        body: [lo, hi],
        dir,
        writers: Number(values.writers),
        log: out,
      })
      out(formatStoreResult(r))
      results.push(r)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  if (values.json) fs.writeFileSync(values.json, `${JSON.stringify(results, null, 2)}\n`)
  return results
}

if (import.meta.main) await main(process.argv.slice(2), (s) => console.log(s))
