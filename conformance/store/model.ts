import fc from 'fast-check'
import type { MailboxId, Modseq, Uid } from 'haraka/core'
import { type AccountStore, type Change, type Flag, type StoreService, StoreError, uidSet } from 'haraka-suite/store'
import { type ModelSpec, runModel } from '../model/run.ts'
import { ALICE, collect, input, message, ORIGIN, type StoreHarness, type StoreInstance, service } from './kit.ts'

interface Msg {
  readonly emailId: string
  readonly flags: string
  readonly modseq: Modseq
}

interface Box {
  readonly name: string
  readonly uidValidity: number
  readonly uidNext: number
  readonly highestModseq: Modseq
  readonly messages: ReadonlyMap<Uid, Msg>
}

export interface Snapshot {
  readonly highest: Modseq
  readonly boxes: ReadonlyMap<MailboxId, Box>
  readonly log: readonly Change[]
}

interface Sys {
  inst: StoreInstance
  svc: StoreService
  store: AccountStore
}

const NAMES = ['A', 'B', 'A/C', 'Old']
const FLAGS: Flag[] = ['\\Seen', '\\Deleted', '\\Flagged', 'work', 'Work', '$Later']

export type Op =
  | { readonly op: 'append'; readonly box: number; readonly flags: Flag[]; readonly count: number }
  | {
      readonly op: 'store'
      readonly box: number
      readonly pick: number[]
      readonly mode: 'add' | 'remove' | 'replace'
      readonly flags: Flag[]
      readonly cond: boolean
    }
  | { readonly op: 'copy'; readonly box: number; readonly to: number; readonly pick: number[]; readonly move: boolean }
  | { readonly op: 'expunge'; readonly box: number; readonly all: boolean; readonly pick: number[] }
  | { readonly op: 'create'; readonly name: number }
  | { readonly op: 'rename'; readonly box: number; readonly name: number }
  | { readonly op: 'delete'; readonly box: number }
  | { readonly op: 'replace'; readonly box: number; readonly pick: number }

export type Step = { readonly kind: 'ops'; readonly ops: Op[] } | { readonly kind: 'restart' }

const box = fc.nat(20)
const pick = fc.array(fc.nat(40), { minLength: 1, maxLength: 4 })
const flags = fc.subarray(FLAGS, { maxLength: 3 })
const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant('append' as const), box, flags, count: fc.integer({ min: 1, max: 3 }) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('store' as const),
      box,
      pick,
      mode: fc.constantFrom('add' as const, 'remove' as const, 'replace' as const),
      flags,
      cond: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('copy' as const), box, to: box, pick, move: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('expunge' as const), box, all: fc.boolean(), pick }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('create' as const), name: fc.nat(NAMES.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('rename' as const), box, name: fc.nat(NAMES.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('delete' as const), box }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('replace' as const), box, pick: fc.nat(40) }) },
)

export const steps = (durable: boolean): fc.Arbitrary<Step[]> =>
  fc.array(
    durable
      ? fc.oneof(
          {
            weight: 9,
            arbitrary: fc.record({
              kind: fc.constant('ops' as const),
              ops: fc.array(op, { minLength: 1, maxLength: 3 }),
            }),
          },
          { weight: 1, arbitrary: fc.constant({ kind: 'restart' as const }) },
        )
      : fc.record({ kind: fc.constant('ops' as const), ops: fc.array(op, { minLength: 1, maxLength: 3 }) }),
    { minLength: 1, maxLength: 25 },
  )

const flagKey = (f: readonly Flag[]) =>
  f
    .map((x) => x.toLowerCase())
    .toSorted()
    .join(' ')

export async function snapshot(store: AccountStore): Promise<Snapshot> {
  const boxes = new Map<MailboxId, Box>()
  for (const mb of await store.mailboxes()) {
    const s = await store.status(mb.id)
    const messages = new Map<Uid, Msg>()
    for (const m of await collect(
      store.fetchMeta(mb.id, { ranges: [[1, 0xffff_ffff]] }, ['flags', 'modseq', 'ids'], {}),
    ))
      messages.set(m.uid, {
        emailId: m.emailId as string,
        flags: flagKey(m.flags as Flag[]),
        modseq: m.modseq as Modseq,
      })
    boxes.set(mb.id, {
      name: mb.name,
      uidValidity: s.uidValidity,
      uidNext: s.uidNext,
      highestModseq: s.highestModseq,
      messages,
    })
  }
  const all: Change[] = []
  let since = 0n
  for (;;) {
    const page = await store.changesSince(since, 50)
    if (page.status !== 'ok') throw new Error('change log expired without a trim')
    all.push(...page.changes)
    if (!page.more) return { highest: page.highest, boxes, log: all }
    since = page.highest
  }
}

const nth = <T>(xs: readonly T[], i: number): T | undefined => (xs.length ? xs[i % xs.length] : undefined)

async function apply(sys: Sys, o: Op, prev: Snapshot): Promise<void> {
  const ids = [...prev.boxes.keys()]
  const id = nth(ids, 'box' in o ? o.box : 0) as MailboxId
  const uids = [...(prev.boxes.get(id)?.messages.keys() ?? [])]
  const picked = (p: number[]) => uidSet(p.map((i) => nth(uids, i) ?? 1))
  const s = sys.store
  switch (o.op) {
    case 'append': {
      const inputs = []
      for (let i = 0; i < o.count; i++) inputs.push(await input(s, message(`${Math.random()}`), o.flags))
      await s.append(id, inputs, ORIGIN)
      return
    }
    case 'store':
      await s.store(id, picked(o.pick), { op: o.mode, flags: o.flags }, o.cond ? prev.highest : null, ORIGIN)
      return
    case 'copy':
      await s.copy(id, picked(o.pick), nth(ids, o.to) as MailboxId, o.move, ORIGIN)
      return
    case 'expunge':
      await s.expunge(id, o.all ? null : picked(o.pick), ORIGIN)
      return
    case 'create':
      await s.createMailbox(NAMES[o.name] as string, {}, ORIGIN)
      return
    case 'rename':
      await s.renameMailbox(id, NAMES[o.name] as string, ORIGIN)
      return
    case 'delete':
      await s.deleteMailbox(id, ORIGIN)
      return
    case 'replace':
      await s.replace(id, nth(uids, o.pick) ?? 1, await input(s, message(`r${Math.random()}`)), ORIGIN)
  }
}

/**
 * Every transition must be explained exactly by the change-log entries it added (08 §6.4): replaying them on the
 * previous snapshot gives the next one. Plus the UID/MODSEQ/UIDVALIDITY rules of contract 1 and 2.
 */
export function checkTransition(prev: Snapshot, next: Snapshot, validities: Set<number>, restart: boolean): string[] {
  const failures: string[] = []
  if (next.highest < prev.highest) failures.push(`HIGHESTMODSEQ dropped ${prev.highest} -> ${next.highest}`)
  const added = next.log.slice(prev.log.length)
  if (
    next.log.length < prev.log.length ||
    next.log.slice(0, prev.log.length).some((c, i) => c.modseq !== prev.log[i]?.modseq)
  )
    failures.push('the change log was rewritten')
  if (restart && added.length) failures.push(`a restart added ${added.length} changes`)
  const model = new Map([...prev.boxes].map(([id, b]) => [id, { name: b.name, messages: new Map(b.messages) }]))
  const touched = new Map<string, Modseq>()
  for (const c of added) {
    if (c.modseq <= prev.highest || c.modseq > next.highest)
      failures.push(`change ${c.type} at ${c.modseq} outside (${prev.highest}, ${next.highest}]`)
    const mb = c.mailbox === null ? undefined : model.get(c.mailbox)
    switch (c.type) {
      case 'append':
        if (!mb) failures.push(`append into unknown mailbox ${c.mailbox}`)
        else if (mb.messages.has(c.uid)) failures.push(`UID ${c.uid} reused in ${mb.name}`)
        else mb.messages.set(c.uid, { emailId: c.emailId, flags: flagKey(c.flags), modseq: c.modseq })
        break
      case 'flags':
        for (const [a, b] of c.uids.ranges)
          for (let u = a; u <= b; u++) {
            const m = mb?.messages.get(u)
            if (!m) failures.push(`flags on missing ${c.mailbox}:${u}`)
            else {
              const flags = c.flags ? flagKey(c.flags) : (next.boxes.get(c.mailbox)?.messages.get(u)?.flags ?? m.flags)
              mb?.messages.set(u, { ...m, flags, modseq: c.modseq })
              touched.set(`${c.mailbox}:${u}`, c.modseq)
            }
          }
        break
      case 'expunge':
        for (const [a, b] of c.uids.ranges)
          for (let u = a; u <= b; u++)
            if (!mb?.messages.delete(u)) failures.push(`expunge of missing ${c.mailbox}:${u}`)
        break
      case 'mailbox-create':
        model.set(c.mailbox, { name: c.name, messages: new Map() })
        break
      case 'mailbox-rename':
        if (mb?.name !== c.from) failures.push(`rename from ${c.from} but mailbox is ${mb?.name}`)
        else mb.name = c.to
        break
      case 'mailbox-delete':
        model.delete(c.mailbox)
        break
      default:
    }
  }
  for (const [id, b] of next.boxes) {
    const m = model.get(id)
    const p = prev.boxes.get(id)
    if (!m) {
      failures.push(`mailbox ${b.name} appeared without a change`)
      continue
    }
    if (m.name !== b.name) failures.push(`mailbox ${id} is ${b.name}, the log says ${m.name}`)
    if (p) {
      if (p.uidValidity !== b.uidValidity) failures.push(`${b.name} UIDVALIDITY changed`)
      if (b.uidNext < p.uidNext) failures.push(`${b.name} UIDNEXT dropped`)
      if (b.highestModseq < p.highestModseq) failures.push(`${b.name} HIGHESTMODSEQ dropped`)
    } else if (validities.has(b.uidValidity)) failures.push(`UIDVALIDITY ${b.uidValidity} reused for ${b.name}`)
    validities.add(b.uidValidity)
    for (const [uid, msg] of b.messages) {
      const want = m.messages.get(uid)
      if (uid >= b.uidNext) failures.push(`${b.name}:${uid} at or above UIDNEXT ${b.uidNext}`)
      if (msg.modseq > b.highestModseq) failures.push(`${b.name}:${uid} MODSEQ above HIGHESTMODSEQ`)
      if (!want) failures.push(`${b.name}:${uid} appeared without a change`)
      else if (want.emailId !== msg.emailId || want.flags !== msg.flags || want.modseq !== msg.modseq)
        failures.push(
          `${b.name}:${uid} is ${JSON.stringify(msg, (_, v) => (typeof v === 'bigint' ? `${v}` : v))}, the log says ${JSON.stringify(want, (_, v) => (typeof v === 'bigint' ? `${v}` : v))}`,
        )
    }
    for (const uid of m.messages.keys())
      if (!b.messages.has(uid)) failures.push(`${b.name}:${uid} vanished without a change`)
  }
  for (const id of model.keys()) if (!next.boxes.has(id)) failures.push(`mailbox ${id} vanished without a change`)
  return failures
}

/** The trial build's property test, generalised to any driver: concurrent sessions, restarts, replay oracle. */
export function modelSpec(h: StoreHarness): ModelSpec<Sys, Snapshot, Step, { restart: boolean }> {
  const validities = new Set<number>()
  return {
    async start() {
      validities.clear()
      const inst = await h.open({ pageSize: 3 })
      const svc = service(inst, { pageSize: 3 })
      await svc.ensureAccount(ALICE)
      return { inst, svc, store: await svc.open(ALICE) }
    },
    async stop(sys) {
      await sys.store.close()
      await sys.svc.close()
      await sys.inst.destroy()
    },
    snapshot: (sys) => snapshot(sys.store),
    steps: steps(h.durable),
    async apply(sys, step, prev) {
      if (step.kind === 'restart') {
        await sys.store.close()
        await sys.svc.close()
        const parts = await sys.inst.restart()
        const svc = service(parts, { pageSize: 3 })
        return { sys: { inst: sys.inst, svc, store: await svc.open(ALICE) }, effects: { restart: true } }
      }
      const results = await Promise.allSettled(step.ops.map((o) => apply(sys, o, prev)))
      for (const r of results) if (r.status === 'rejected' && !(r.reason instanceof StoreError)) throw r.reason
      return { sys, effects: { restart: false } }
    },
    check: (prev, next, effects) => checkTransition(prev, next, validities, effects.restart),
    async finish(sys) {
      const report = await sys.svc.verify(ALICE)
      return report.problems.map((p) => `verify: ${p.code} ${p.detail}`)
    },
  }
}

export function runStoreModel(h: StoreHarness, opts: { numRuns?: number; seed?: number } = {}): Promise<void> {
  return runModel(modelSpec(h), opts)
}
