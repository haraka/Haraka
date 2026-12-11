import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MailboxId } from 'haraka/core'
import { type AccountStore, type StoreService, uidSet } from 'haraka-suite/store'
import { killHard, spawnServer } from '../lib/spawn.ts'
import { childState, runCrashLoop } from '../crash/loop.ts'
import { ALICE, collect, input, message, ORIGIN, readAll, type StoreParts, service } from './kit.ts'

export const BOXES = ['INBOX', 'Archive'] as const
export type BoxName = (typeof BOXES)[number]

/** What the workload can ask of the process under test. Every reply is sent only after the call resolved. */
export interface CrashOps {
  append(box: BoxName, text: string): Promise<{ uid: number; modseq: string }>
  move(from: BoxName, uid: number, to: BoxName): Promise<{ uid: number | null; modseq: string }>
  flag(box: BoxName, uid: number): Promise<void>
}

export interface CrashTarget {
  /** Starts the process that will be killed; `ops` reach the store through it. */
  /** `output`: what the process wrote, for the failure message when it dies on its own. */
  start(): Promise<{ child: ChildProcess; ops: CrashOps; stop(): Promise<void>; output?: () => string }>
  /** After the kill: the same data opened in this process, for the check. */
  inspect(): Promise<StoreParts & { close(): Promise<void> }>
}

/** A module the host process imports: `openParts(dataRef)` opens a driver and a blob store on durable data. */
export interface HostModule {
  openParts(dataRef: string): Promise<StoreParts & { close(): Promise<void> }>
}

/** The AccountStore side of `CrashOps`, shared by the host process and in-process targets. */
export function storeOps(store: AccountStore): CrashOps {
  const ids = new Map<string, MailboxId>()
  const id = async (name: string) => {
    let found = ids.get(name)
    if (!found) {
      found = (await store.mailboxes()).find((m) => m.name === name)?.id as MailboxId
      ids.set(name, found)
    }
    return found
  }
  return {
    async append(box, text) {
      const r = await store.append(await id(box), [await input(store, text)], ORIGIN)
      return { uid: r.uids[0] as number, modseq: `${r.modseq}` }
    },
    async move(from, uid, to) {
      const r = await store.copy(await id(from), uidSet([uid]), await id(to), true, ORIGIN)
      return { uid: r.mapping[0]?.[1] ?? null, modseq: `${r.modseq}` }
    },
    async flag(box, uid) {
      await store.store(await id(box), uidSet([uid]), { op: 'add', flags: ['\\Flagged'] }, null, ORIGIN)
    },
  }
}

const HOST = path.join(import.meta.dirname, 'host.ts')

/** Any driver: a host child process serves `CrashOps` over IPC from `module`'s parts; the host is what gets killed. */
export function hostTarget(module: string, dataRef: string): CrashTarget {
  return {
    async start() {
      const s = await spawnServer<Record<string, never>>({ command: process.execPath, args: [HOST, module, dataRef] })
      return { child: s.child, ops: ipcOps(s.child), stop: async () => {}, output: s.output }
    },
    async inspect() {
      const mod = (await import(pathToFileURL(module).href)) as HostModule
      return mod.openParts(dataRef)
    },
  }
}

/** Calls `op` in a host child over IPC; every call rejects once the child exits. */
export function ipcCaller(child: ChildProcess): (op: string, args: unknown[]) => Promise<never> {
  let next = 0
  const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>()
  child.on('message', (m: { id: number; ok: boolean; result: never; error: string }) => {
    const p = pending.get(m.id)
    pending.delete(m.id)
    if (m.ok) p?.resolve(m.result)
    else p?.reject(new Error(m.error))
  })
  child.once('exit', () => {
    for (const p of pending.values()) p.reject(new Error('host exited'))
    pending.clear()
  })
  return (op, args) =>
    new Promise<never>((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve, reject })
      child.send({ id, op, args }, (err) => err && reject(err))
    })
}

function ipcOps(child: ChildProcess): CrashOps {
  const call = ipcCaller(child)
  return {
    append: (...args) => call('append', args),
    move: (...args) => call('move', args),
    flag: (...args) => call('flag', args),
  }
}

interface Place {
  box: BoxName
  uid: number
}

/** What the clients were promised, at store level (the trial build's ledger without IMAP). */
export class StoreLedger {
  readonly acked = new Map<string, Place>()
  readonly unacked = new Set<string>()
  readonly inflight = new Map<string, BoxName>()
  readonly flagged = new Set<string>()
  /** Ids a mover or the flagger is working on; the other leaves them alone. */
  readonly busy = new Set<string>()
  readonly uids = new Map<BoxName, Set<number>>(BOXES.map((b) => [b, new Set()]))
  readonly modseqs = new Set<string>()
  readonly errors: string[] = []
  maxModseq = 0n
  counts = { append: 0, move: 0, flag: 0 }
  #next = 0

  newId(): string {
    const id = `${++this.#next}`
    this.unacked.add(id)
    return id
  }

  /** A UID or MODSEQ handed out twice is a failure (contract 1 and 2). */
  seen(box: BoxName, uid: number | null, modseq: string | null): void {
    if (uid !== null) {
      const set = this.uids.get(box) as Set<number>
      if (set.has(uid)) this.errors.push(`UID ${uid} in ${box} handed out twice`)
      set.add(uid)
    }
    if (modseq !== null) {
      if (this.modseqs.has(modseq)) this.errors.push(`MODSEQ ${modseq} handed out twice`)
      this.modseqs.add(modseq)
      if (BigInt(modseq) > this.maxModseq) this.maxModseq = BigInt(modseq)
    }
  }

  ack(id: string, place: Place, kind: 'append' | 'move'): void {
    this.unacked.delete(id)
    this.acked.set(id, place)
    this.counts[kind]++
  }

  reconcile(
    found: Map<string, (Place & { flagged: boolean })[]>,
    status: Record<BoxName, { uidNext: number; highestModseq: bigint }>,
  ): string[] {
    const failures = [...this.errors.splice(0)]
    for (const [id, where] of this.acked) {
      const places = found.get(id) ?? []
      const p = places[0]
      if (places.length !== 1 || !p) failures.push(`acknowledged message ${id} found ${places.length} times`)
      else if ((p.box !== where.box || p.uid !== where.uid) && this.inflight.get(id) !== p.box)
        failures.push(`message ${id} at ${p.box}:${p.uid}, acknowledged at ${where.box}:${where.uid}`)
      else if (this.flagged.has(id) && !p.flagged) failures.push(`message ${id} lost an acknowledged \\Flagged`)
    }
    for (const [id, places] of found) {
      if (places.length > 1) failures.push(`message ${id} duplicated`)
      else if (!this.acked.has(id) && !this.unacked.has(id)) failures.push(`unknown message ${id}`)
    }
    for (const box of BOXES) {
      const max = Math.max(0, ...(this.uids.get(box) as Set<number>))
      if (status[box].uidNext <= max)
        failures.push(`${box} UIDNEXT ${status[box].uidNext} not above UID ${max} handed out`)
    }
    let hms = 0n
    for (const b of BOXES) if (status[b].highestModseq > hms) hms = status[b].highestModseq
    if (hms < this.maxModseq) failures.push(`HIGHESTMODSEQ ${hms} below MODSEQ ${this.maxModseq} handed out`)
    for (const [id, places] of found) {
      const p = places[0] as Place
      if (places.length === 1) {
        this.unacked.delete(id)
        this.acked.set(id, { box: p.box, uid: p.uid })
      }
    }
    this.inflight.clear()
    this.busy.clear()
    return failures
  }
}

async function appendOne(ops: CrashOps, ledger: StoreLedger, box: BoxName): Promise<void> {
  const id = ledger.newId()
  const r = await ops.append(box, message(id, { 'X-Ledger': id }))
  ledger.seen(box, r.uid, r.modseq)
  ledger.ack(id, { box, uid: r.uid }, 'append')
}

async function workload(ops: CrashOps, ledger: StoreLedger, alive: () => boolean): Promise<void> {
  const appender = async (box: BoxName) => {
    while (alive()) await appendOne(ops, ledger, box)
  }
  const pick = (box: BoxName) => {
    const ids = [...ledger.acked].filter(([id, p]) => p.box === box && !ledger.inflight.has(id) && !ledger.busy.has(id))
    return ids[Math.floor(Math.random() * ids.length)]
  }
  const mover = async (from: BoxName, to: BoxName) => {
    while (alive()) {
      const chosen = pick(from)
      if (!chosen) {
        await new Promise((r) => setTimeout(r, 2))
        continue
      }
      const [id, place] = chosen
      ledger.inflight.set(id, to)
      ledger.busy.add(id)
      const r = await ops.move(from, place.uid, to)
      ledger.seen(to, r.uid, r.uid === null ? null : r.modseq)
      if (r.uid !== null) ledger.ack(id, { box: to, uid: r.uid }, 'move')
      ledger.inflight.delete(id)
      ledger.busy.delete(id)
    }
  }
  const flagger = async () => {
    while (alive()) {
      const chosen = pick('INBOX')
      if (!chosen) {
        await new Promise((r) => setTimeout(r, 2))
        continue
      }
      ledger.busy.add(chosen[0])
      await ops.flag('INBOX', chosen[1].uid)
      ledger.flagged.add(chosen[0])
      ledger.busy.delete(chosen[0])
      ledger.counts.flag++
    }
  }
  await Promise.all([
    appender('INBOX'),
    appender('INBOX'),
    appender('Archive'),
    mover('INBOX', 'Archive'),
    mover('Archive', 'INBOX'),
    flagger(),
  ])
}

async function check(target: CrashTarget, ledger: StoreLedger, i: number): Promise<string[]> {
  const parts = await target.inspect()
  const svc: StoreService = service(parts)
  try {
    const store = await svc.open(ALICE)
    const found = new Map<string, (Place & { flagged: boolean })[]>()
    const status = {} as Record<BoxName, { uidNext: number; highestModseq: bigint }>
    for (const mb of await store.mailboxes()) {
      if (!BOXES.includes(mb.name as BoxName)) continue
      const box = mb.name as BoxName
      status[box] = await store.status(mb.id)
      for (const m of await collect(store.fetchMeta(mb.id, { ranges: [[1, 0xffff_ffff]] }, ['blob', 'flags'], {}))) {
        const text = (await readAll(await parts.blobs.get(m.blob as never))).toString()
        const id = /X-Ledger: (\d+)/.exec(text)?.[1] as string
        found.set(id, [
          ...(found.get(id) ?? []),
          { box, uid: m.uid, flagged: (m.flags as string[]).includes('\\Flagged') },
        ])
      }
    }
    const failures = ledger.reconcile(found, status)
    const report = await svc.verify(ALICE)
    failures.push(...report.problems.map((p) => `verify: ${p.code} ${p.detail}`))
    await store.close()
    return failures.map((f) => `iteration ${i}: ${f}`)
  } finally {
    await svc.close()
    await parts.close()
  }
}

export interface StoreCrashResult {
  readonly iterations: number
  readonly meanKillMs: number
  readonly failures: readonly string[]
  readonly counts: StoreLedger['counts']
  readonly messages: number
}

/**
 * 08 §8: kill -9 at a random moment under concurrent APPEND (after at least one acknowledged APPEND per iteration), MOVE both ways and STORE, then check that every
 * acknowledged change is there exactly once, nothing unknown appeared, no UID or MODSEQ was handed out twice,
 * UIDNEXT and HIGHESTMODSEQ cover everything seen, and verify passes. The account must exist before the first start.
 */
export async function storeCrashTest(
  target: CrashTarget,
  opts: { iterations: number; killAfterMs?: [number, number]; onIteration?: (i: number, ledger: StoreLedger) => void },
): Promise<StoreCrashResult> {
  const ledger = new StoreLedger()
  let stop: (() => Promise<void>) | null = null
  const result = await runCrashLoop({
    iterations: opts.iterations,
    killAfterMs: opts.killAfterMs ?? [20, 200],
    async start() {
      const s = await target.start()
      stop = s.stop
      // The kill timer starts after one acknowledged APPEND: on a loaded machine a timed kill can land before any.
      await appendOne(s.ops, ledger, 'INBOX').catch(async (err: Error) => {
        await killHard(s.child)
        throw new Error(`the first APPEND failed: ${err.message}; ${childState(s.child, s.output)}`)
      })
      return { child: s.child, endpoints: s.ops, output: s.output }
    },
    workload: (ops, alive) => workload(ops, ledger, alive),
    async check(i) {
      await stop?.()
      return check(target, ledger, i)
    },
    onIteration: (i) => opts.onIteration?.(i, ledger),
  })
  return { ...result, counts: ledger.counts, messages: ledger.acked.size }
}
