import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AccountId, MailboxId } from 'haraka/core'
import { createFsBlobStore } from 'haraka/blob-fs'
import {
  type AccountDriver,
  type BlobStore,
  createMemoryBlobStore,
  type MailStoreDriver,
  type NewMessage,
} from 'haraka-suite/store'
import { createSqliteDriver, type StoreProcesses, startStoreProcesses } from '#suite/store-sqlite/index'
import { buildFixtureIndex } from './fixture-index.ts'
import { message, service } from './kit.ts'

export interface BenchOptions {
  /** Sequential calls for the per-call cost. */
  readonly calls: number
  /** Concurrent appenders per run. */
  readonly concurrency: readonly number[]
  readonly accounts: readonly number[]
  readonly seconds: number
  readonly groupCommitMs: number
  readonly fullfsync: boolean
  readonly root: string
}

export interface BenchResult {
  readonly ipc: {
    readonly inProcessUs: number
    readonly storeProcessUs: number
    readonly costUs: number
    readonly pipelinedUs: number
  }
  readonly append: readonly {
    readonly mode: 'in-process' | 'store-process' | 'store-process+blob-fs'
    readonly accounts: number
    readonly concurrency: number
    readonly msgPerSec: number
  }[]
}

const INIT = { mailboxes: [{ name: 'INBOX', specialUse: [] }] }

async function timeCalls(n: number, call: () => Promise<unknown>): Promise<number> {
  for (let i = 0; i < Math.min(200, n); i++) await call()
  const t = process.hrtime.bigint()
  for (let i = 0; i < n; i++) await call()
  return Number(process.hrtime.bigint() - t) / 1000 / n
}

async function setup(driver: MailStoreDriver, accounts: number) {
  const out: { d: AccountDriver; inbox: MailboxId }[] = []
  for (let i = 0; i < accounts; i++) {
    const a = `bench${i}` as AccountId
    await driver.createAccount(a, INIT).catch(() => undefined)
    const d = await driver.open(a)
    out.push({ d, inbox: ((await d.mailboxes()).find((m) => m.name === 'INBOX') as { id: MailboxId }).id })
  }
  return out
}

/** `concurrency` appenders spread over the accounts, each one APPEND per call, at least once, for `seconds`. */
async function appendRate(
  targets: { d: AccountDriver; inbox: MailboxId }[],
  concurrency: number,
  seconds: number,
  msg: () => Promise<NewMessage>,
): Promise<number> {
  let n = 0
  const end = Date.now() + seconds * 1000
  await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const t = targets[i % targets.length] as (typeof targets)[number]
      do {
        await t.d.append(t.inbox, [await msg()])
        n++
      } while (Date.now() < end)
    }),
  )
  return n / seconds
}

/** 08 §12 / §10 M4: IPC cost per store call and APPEND throughput with group commit, per store process. */
export async function runBench(o: BenchOptions): Promise<BenchResult> {
  const text = Buffer.from(message('bench'))
  const blobs = createMemoryBlobStore()
  const w = blobs.writer()
  await w.write(text)
  const blob = (await w.commit()).id
  const prepared: NewMessage = {
    blob,
    index: buildFixtureIndex(text, blob, Date.now()),
    flags: [],
    internalDate: Date.now(),
  }
  const fixed = async () => prepared

  const local = createSqliteDriver({
    dir: path.join(o.root, 'local'),
    groupCommitMs: o.groupCommitMs,
    fullfsync: o.fullfsync,
  })
  const procs: StoreProcesses = await startStoreProcesses({
    dir: path.join(o.root, 'remote'),
    socketDir: path.join(o.root, 's'),
    count: 1,
    groupCommitMs: o.groupCommitMs,
    fullfsync: o.fullfsync,
  })
  const remote = procs.client()
  try {
    const [l] = await setup(local, 1)
    const [r] = await setup(remote, 1)
    const lt = l as NonNullable<typeof l>
    const rt = r as NonNullable<typeof r>
    const inProcessUs = await timeCalls(o.calls, () => lt.d.status(lt.inbox))
    const storeProcessUs = await timeCalls(o.calls, () => rt.d.status(rt.inbox))
    const t = process.hrtime.bigint()
    await Promise.all(Array.from({ length: o.calls }, () => rt.d.status(rt.inbox)))
    const pipelinedUs = Number(process.hrtime.bigint() - t) / 1000 / o.calls
    const append: BenchResult['append'][number][] = []
    for (const accounts of o.accounts) {
      const lts = await setup(local, accounts)
      const rts = await setup(remote, accounts)
      for (const concurrency of o.concurrency) {
        append.push({
          mode: 'in-process',
          accounts,
          concurrency,
          msgPerSec: await appendRate(lts, concurrency, o.seconds, fixed),
        })
        append.push({
          mode: 'store-process',
          accounts,
          concurrency,
          msgPerSec: await appendRate(rts, concurrency, o.seconds, fixed),
        })
      }
    }
    const fsBlobs: BlobStore = await createFsBlobStore({ dir: path.join(o.root, 'blobs') })
    const svcBlobs = service({ driver: remote, blobs: fsBlobs })
    let seq = 0
    const viaBlobFs = async (): Promise<NewMessage> => {
      const bytes = Buffer.from(message(`fs${seq++}`))
      const bw = fsBlobs.writer()
      await bw.write(bytes)
      const id = (await bw.commit()).id
      return { blob: id, index: buildFixtureIndex(bytes, id, 0), flags: [], internalDate: 0 }
    }
    const top = Math.max(...o.concurrency)
    append.push({
      mode: 'store-process+blob-fs',
      accounts: 1,
      concurrency: top,
      msgPerSec: await appendRate(await setup(remote, 1), top, o.seconds, viaBlobFs),
    })
    await svcBlobs.close()
    await fsBlobs.close()
    return { ipc: { inProcessUs, storeProcessUs, costUs: storeProcessUs - inProcessUs, pipelinedUs }, append }
  } finally {
    await remote.close()
    await procs.close()
    await local.close()
  }
}

export async function main(argv: readonly string[]): Promise<BenchResult> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      calls: { type: 'string', default: '5000' },
      concurrency: { type: 'string', default: '1,8,32,128' },
      accounts: { type: 'string', default: '1,8' },
      seconds: { type: 'string', default: '3' },
      'group-commit-ms': { type: 'string', default: '0' },
      fullfsync: { type: 'boolean', default: false },
    },
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4b-'))
  try {
    const list = (s: string) => s.split(',').map(Number)
    return await runBench({
      calls: Number(values.calls),
      concurrency: list(values.concurrency),
      accounts: list(values.accounts),
      seconds: Number(values.seconds),
      groupCommitMs: Number(values['group-commit-ms']),
      fullfsync: values.fullfsync,
      root,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`)
