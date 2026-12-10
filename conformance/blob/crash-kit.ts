import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import type { BlobId } from '@haraka/core'
import { bounded } from '@haraka/testing'
import { killHard, withoutCoverage } from '../lib/spawn.ts'
import type { BlobHostModule, ChildReport } from './crash-child.ts'

const CHILD = path.join(import.meta.dirname, 'crash-child.ts')

export interface BlobCrashOptions {
  /** Module exporting `openBlobs(dir)` (`BlobHostModule`). */
  readonly module: string
  readonly dir: string
  readonly iterations: number
  /** Writer processes sharing the directory. Default 3. */
  readonly writers?: number
  /** Also run a process that sweeps and compacts in a loop. Default true. */
  readonly sweeper?: boolean
  /** What the children must have reported in an iteration before the kill timer starts. Default: one acked blob. */
  readonly killWhen?: (progress: BlobCrashProgress) => boolean
  /** The kill lands at a random time in [min, max) ms after `killWhen` holds. */
  readonly killAfterMs?: readonly [number, number]
}

/** Reports of the current iteration. */
export interface BlobCrashProgress {
  readonly acked: number
  readonly deleted: number
  readonly torn: number
}

export interface BlobCrashResult {
  readonly iterations: number
  readonly acked: number
  readonly deleted: number
  readonly failures: readonly string[]
}

async function start(module: string, dir: string, role: string, onReport: (m: ChildReport) => void) {
  // A killed child leaves an empty coverage file, which drops the whole coverage report.
  const child = fork(CHILD, [module, dir, role], {
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
    env: withoutCoverage(process.env),
  })
  let stderr = ''
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d
  })
  await new Promise<void>((resolve, reject) => {
    child.on('message', (m: ChildReport | { ready: true }) => {
      if ('ready' in m) resolve()
      else onReport(m)
    })
    child.once('exit', (code) => reject(new Error(`${role} exited ${code} before ready: ${stderr.slice(-2000)}`)))
  })
  return child
}

/**
 * kill -9 of every process writing, deleting, sweeping and compacting one blob directory at a random moment, then
 * a check in this process: every acknowledged blob is there with its exact bytes, every acknowledged delete stuck,
 * no read in a child returned wrong bytes, and (when the store has one) `verify` is clean. At the end a sweep of
 * everything unacknowledged leaves exactly the acknowledged set.
 */
export async function blobCrashTest(o: BlobCrashOptions): Promise<BlobCrashResult> {
  const mod = (await import(pathToFileURL(o.module).href)) as BlobHostModule
  const acked = new Map<BlobId, number>()
  const deleting = new Set<BlobId>()
  const deleted = new Set<BlobId>()
  const failures: string[] = []
  const [min, max] = o.killAfterMs ?? [100, 600]
  const killWhen = o.killWhen ?? ((p: BlobCrashProgress) => p.acked >= 1)
  const progress = { acked: 0, deleted: 0, torn: 0 }
  let armed = () => {}
  const report = (m: ChildReport) => {
    if ('acked' in m) {
      acked.set(m.acked, m.size)
      deleted.delete(m.acked)
      progress.acked++
    } else if ('deleting' in m) deleting.add(m.deleting)
    else if ('deleted' in m) {
      deleting.delete(m.deleted)
      acked.delete(m.deleted)
      deleted.add(m.deleted)
      progress.deleted++
    } else {
      failures.push(`torn read of ${m.torn}: ${m.detail}`)
      progress.torn++
    }
    if (killWhen(progress)) armed()
  }
  let i = 0
  for (; i < o.iterations && !failures.length; i++) {
    const roles = [
      ...Array.from({ length: o.writers ?? 3 }, () => 'writer'),
      ...(o.sweeper === false ? [] : ['sweeper']),
    ]
    Object.assign(progress, { acked: 0, deleted: 0, torn: 0 })
    const ready = new Promise<void>((resolve) => {
      armed = resolve
    })
    const started = await Promise.allSettled(roles.map((r) => start(o.module, o.dir, r, report)))
    const children = started.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
    const failedStart = started.find((s): s is PromiseRejectedResult => s.status === 'rejected')
    if (failedStart) {
      // the children that did start would keep writing into the directory the caller removes next
      await Promise.all(children.map(killHard))
      throw failedStart.reason
    }
    try {
      // Armed by reported progress, not elapsed time: on a loaded machine a timed kill can land before any write.
      await bounded(ready, `iteration ${i}: ${JSON.stringify(progress)} reported, killWhen still false`, 120_000)
      await sleep(min + Math.floor(Math.random() * (max - min)))
    } finally {
      await Promise.all(children.map(killHard))
    }
    const store = await mod.openBlobs(o.dir)
    try {
      for (const [id, size] of acked) {
        if (deleting.has(id)) continue
        const bytes = await readBlob(store, id)
        if (bytes === null) failures.push(`iteration ${i}: acknowledged ${id} lost`)
        else if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== id)
          failures.push(`iteration ${i}: acknowledged ${id} reads ${bytes.length} bytes that do not hash to it`)
      }
      for (const id of deleted)
        if (!deleting.has(id) && !acked.has(id) && (await store.has(id)))
          failures.push(`iteration ${i}: deleted ${id} came back`)
      const verify = (store as { verify?: () => Promise<{ problems: readonly { code: string; detail: string }[] }> })
        .verify
      if (verify)
        for (const p of (await verify.call(store)).problems) failures.push(`iteration ${i}: ${p.code} ${p.detail}`)
    } finally {
      await store.close()
    }
    // An in-flight delete may or may not have happened; either way it is settled now.
    for (const id of deleting) acked.delete(id)
    deleting.clear()
  }
  const store = await mod.openBlobs(o.dir)
  try {
    await store.sweep((id) => acked.has(id), { graceMs: 0 })
    const left = new Set<BlobId>()
    for await (const page of store.list()) for (const id of page) left.add(id)
    for (const id of acked.keys()) if (!left.has(id)) failures.push(`after the final sweep: ${id} missing`)
    for (const id of left) if (!acked.has(id)) failures.push(`after the final sweep: unacknowledged ${id} left`)
  } finally {
    await store.close()
  }
  return { iterations: i, acked: acked.size, deleted: deleted.size, failures }
}

async function readBlob(store: Awaited<ReturnType<BlobHostModule['openBlobs']>>, id: BlobId): Promise<Buffer | null> {
  if (!(await store.has(id))) return null
  const chunks: Uint8Array[] = []
  for await (const c of await store.get(id)) chunks.push(c)
  return Buffer.concat(chunks)
}
