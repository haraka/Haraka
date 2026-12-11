import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AccountId, MailboxId } from 'haraka/core'
import { createPackBlobStore } from '#suite/blob-pack/index'
import { createFsBlobStore } from 'haraka/blob-fs'
import { type AccountDriver, type BlobStore, createMemoryBlobStore } from 'haraka-suite/store'
import { createSqliteDriver, startStoreProcesses } from '#suite/store-sqlite/index'
import { buildFixtureIndex } from '../store/fixture-index.ts'
import { message } from '../store/kit.ts'

/** `memory` is the baseline: what the rest of the path costs without a durable blob store. */
export type BlobDriverName = 'pack' | 'fs' | 'memory'

export interface PackBenchOptions {
  readonly drivers: readonly BlobDriverName[]
  /** Concurrent writers per run. */
  readonly concurrency: readonly number[]
  readonly seconds: number
  /** Bytes per message: a header block padded with a random body. */
  readonly size: number
  /** Also run the full delivery path: new blob, then APPEND through one store-sqlite store process. */
  readonly full: boolean
  /** store-sqlite F_FULLFSYNC for the full path (blob fsyncs are F_FULLFSYNC on macOS regardless). */
  readonly fullfsync: boolean
  readonly groupCommitMs: number
  /** Store processes and accounts for the full path; 0 processes runs store-sqlite in this process. */
  readonly storeProcesses: number
  readonly accounts: number
  /** Pack's segment fsyncs run in store-sqlite's commit round (`syncFile`). */
  readonly syncViaStore: boolean
  readonly root: string
}

export interface PackBenchRow {
  readonly mode: 'blob' | 'blob+append'
  readonly driver: BlobDriverName
  readonly concurrency: number
  readonly messages: number
  readonly msgPerSec: number
  /** Median and 99th percentile commit latency, ms (blob commit, or blob commit + APPEND). */
  readonly p50Ms: number
  readonly p99Ms: number
}

const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }

function messageOfSize(n: number, size: number): Buffer {
  const head = message(`b${n}`, {}, '')
  const pad = Math.max(0, size - head.length)
  return Buffer.concat([
    Buffer.from(head),
    Buffer.from(
      randomBytes(Math.ceil(pad / 2))
        .toString('hex')
        .slice(0, pad),
    ),
  ])
}

async function openBlobs(
  driver: BlobDriverName,
  dir: string,
  sync?: (file: string) => Promise<void>,
): Promise<BlobStore> {
  if (driver === 'memory') return createMemoryBlobStore()
  return driver === 'pack' ? createPackBlobStore({ dir, ...(sync ? { sync } : {}) }) : createFsBlobStore({ dir })
}

const quantile = (sorted: readonly number[], q: number) =>
  sorted.length ? (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number) : 0

/** `concurrency` loops of `op`, each at least once, for `seconds`: messages per second and latency quantiles. */
async function rate(concurrency: number, seconds: number, op: (n: number) => Promise<void>) {
  const lat: number[] = []
  let seq = 0
  const end = Date.now() + seconds * 1000
  const t0 = performance.now()
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      do {
        const t = performance.now()
        await op(seq++)
        lat.push(performance.now() - t)
      } while (Date.now() < end)
    }),
  )
  const elapsed = (performance.now() - t0) / 1000
  lat.sort((a, b) => a - b)
  return {
    messages: lat.length,
    msgPerSec: Math.round(lat.length / elapsed),
    p50Ms: quantile(lat, 0.5),
    p99Ms: quantile(lat, 0.99),
  }
}

async function put(blobs: BlobStore, bytes: Buffer) {
  const w = blobs.writer()
  await w.write(bytes.subarray(0, bytes.length >> 1))
  await w.write(bytes.subarray(bytes.length >> 1))
  return w.commit()
}

/** New-message throughput of the blob drivers, alone and on the full delivery path. */
export async function runPackBench(o: PackBenchOptions): Promise<PackBenchRow[]> {
  const rows: PackBenchRow[] = []
  let run = 0
  for (const driver of o.drivers) {
    for (const concurrency of o.concurrency) {
      const blobs = await openBlobs(driver, path.join(o.root, `blobs-${run++}`))
      try {
        const r = await rate(concurrency, o.seconds, async (n) => {
          await put(blobs, messageOfSize(n, o.size))
        })
        rows.push({ mode: 'blob', driver, concurrency, ...r })
      } finally {
        await blobs.close()
      }
    }
  }
  if (!o.full) return rows
  const sqlite = { dir: path.join(o.root, 'meta'), groupCommitMs: o.groupCommitMs, fullfsync: o.fullfsync }
  const procs = o.storeProcesses
    ? await startStoreProcesses({ ...sqlite, socketDir: path.join(o.root, 's'), count: o.storeProcesses })
    : null
  const client = procs ? procs.client() : createSqliteDriver(sqlite)
  try {
    for (const driver of o.drivers) {
      for (const concurrency of o.concurrency) {
        const targets: { d: AccountDriver; inbox: MailboxId }[] = []
        for (let a = 0; a < o.accounts; a++) {
          const account = `bench${run}-${a}` as AccountId
          await client.createAccount(account, INIT)
          const d = await client.open(account)
          targets.push({ d, inbox: ((await d.mailboxes()).find((m) => m.name === 'INBOX') as { id: MailboxId }).id })
        }
        const sync = o.syncViaStore ? (file: string) => client.syncFile(file) : undefined
        const blobs = await openBlobs(driver, path.join(o.root, `blobs-${run++}`), sync)
        try {
          const r = await rate(concurrency, o.seconds, async (n) => {
            const bytes = messageOfSize(n, o.size)
            const { id } = await put(blobs, bytes)
            const t = targets[n % targets.length] as (typeof targets)[number]
            await t.d.append(t.inbox, [
              { blob: id, index: buildFixtureIndex(bytes, id, 0), flags: [], internalDate: 0 },
            ])
          })
          rows.push({ mode: 'blob+append', driver, concurrency, ...r })
        } finally {
          await blobs.close()
        }
      }
    }
  } finally {
    await client.close()
    await procs?.close()
  }
  return rows
}

export async function main(argv: readonly string[]): Promise<PackBenchRow[]> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      drivers: { type: 'string', default: 'pack,fs' },
      concurrency: { type: 'string', default: '1,8,32,128' },
      seconds: { type: 'string', default: '3' },
      size: { type: 'string', default: '10240' },
      full: { type: 'boolean', default: false },
      fullfsync: { type: 'boolean', default: false },
      'group-commit-ms': { type: 'string', default: '2' },
      'store-processes': { type: 'string', default: '1' },
      accounts: { type: 'string', default: '1' },
      'sync-via-store': { type: 'boolean', default: false },
      root: { type: 'string' },
    },
  })
  const root = fs.mkdtempSync(path.join(values.root ?? os.tmpdir(), 'h4-blobpack-b-'))
  try {
    return await runPackBench({
      drivers: values.drivers.split(',') as BlobDriverName[],
      concurrency: values.concurrency.split(',').map(Number),
      seconds: Number(values.seconds),
      size: Number(values.size),
      full: values.full,
      fullfsync: values.fullfsync,
      groupCommitMs: Number(values['group-commit-ms']),
      storeProcesses: Number(values['store-processes']),
      accounts: Number(values.accounts),
      syncViaStore: values['sync-via-store'],
      root,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`)
