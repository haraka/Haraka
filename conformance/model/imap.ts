import fc from 'fast-check'
import { RawImap } from '../clients/imap-raw.ts'
import { lmtpSend } from '../clients/lmtp.ts'
import type { ModelSpec } from './run.ts'

/**
 * The IMAP-visible store invariants of 08 §6.1, checked through the protocol so they hold for any server and driver:
 *   - a new mailbox never reuses a UIDVALIDITY; UIDNEXT and HIGHESTMODSEQ never drop;
 *   - a UID keeps its message, a message's MODSEQ never drops, and flags change only on addressed messages, with a
 *     higher MODSEQ;
 *   - messages disappear only where a step removed them and appear only where a step put them, one each: nothing
 *     lost, nothing duplicated;
 *   - a restart changes nothing.
 */
export interface Msg {
  xid: string
  modseq: number
  flags: string
}
export interface Box {
  path: string
  uidnext: number
  hms: number
  msgs: Map<number, Msg>
}
/** keyed by UIDVALIDITY */
export type Snapshot = Map<number, Box>

export interface Effects {
  touched: Set<string>
  removed: Set<string>
  deleted: Set<number>
  arrivals: Map<number, string[]>
  renamed: boolean
  restarted: boolean
  /** RENAME INBOX moves its messages into a new mailbox (RFC 3501 section 6.3.5) */
  inboxTo?: { path: string; xids: string[] }
}

export const key = (uv: number, uid: number) => `${uv}:${uid}`

export function newEffects(): Effects {
  return {
    touched: new Set(),
    removed: new Set(),
    deleted: new Set(),
    arrivals: new Map(),
    renamed: false,
    restarted: false,
  }
}

/** checks one transition; `everUv` holds every UIDVALIDITY seen so far and is updated */
export function checkTransition(prev: Snapshot, next: Snapshot, fx: Effects, everUv: Set<number>): string[] {
  const f: string[] = []
  if (
    fx.restarted &&
    JSON.stringify([...prev].map(([k, b]) => [k, b.path, b.uidnext, b.hms, [...b.msgs]])) !==
      JSON.stringify([...next].map(([k, b]) => [k, b.path, b.uidnext, b.hms, [...b.msgs]]))
  ) {
    f.push('restart changed the mailboxes')
  }
  for (const [uv, b] of next) {
    const before = prev.get(uv)
    if (!before) {
      if (everUv.has(uv)) f.push(`UIDVALIDITY ${uv} reused (${b.path})`)
      everUv.add(uv)
      const expected = fx.inboxTo?.path === b.path ? fx.inboxTo.xids : []
      const got = [...b.msgs.values()].map((m) => m.xid).sort()
      if (JSON.stringify(got) !== JSON.stringify(expected))
        f.push(`new mailbox ${b.path} has unexpected messages ${got.join(',')}`)
      continue
    }
    if (!fx.renamed && b.path !== before.path) f.push(`mailbox ${uv} renamed from ${before.path} to ${b.path}`)
    if (b.uidnext < before.uidnext) f.push(`UIDNEXT of ${b.path} dropped ${before.uidnext} -> ${b.uidnext}`)
    if (b.hms < before.hms) f.push(`HIGHESTMODSEQ of ${b.path} dropped ${before.hms} -> ${b.hms}`)
    const arrivals = [...(fx.arrivals.get(uv) ?? [])]
    for (const [uid, m] of b.msgs) {
      if (m.modseq > b.hms) f.push(`MODSEQ ${m.modseq} of ${b.path} UID ${uid} above HIGHESTMODSEQ ${b.hms}`)
      const old = before.msgs.get(uid)
      if (old) {
        if (m.xid !== old.xid) f.push(`${b.path} UID ${uid} changed message ${old.xid} -> ${m.xid}`)
        if (m.modseq < old.modseq) f.push(`${b.path} UID ${uid} MODSEQ dropped`)
        if (m.flags !== old.flags) {
          if (!fx.touched.has(key(uv, uid))) f.push(`${b.path} UID ${uid} flags changed untouched`)
          if (m.modseq <= old.modseq) f.push(`${b.path} UID ${uid} flags changed without a new MODSEQ`)
        }
        continue
      }
      if (uid < before.uidnext) f.push(`${b.path} new UID ${uid} below old UIDNEXT ${before.uidnext}`)
      const at = arrivals.indexOf(m.xid)
      if (at < 0) f.push(`message ${m.xid} appeared in ${b.path} unexplained (duplicate?)`)
      else arrivals.splice(at, 1)
    }
    for (const [uid, m] of before.msgs) {
      if (!b.msgs.has(uid) && !fx.removed.has(key(uv, uid))) f.push(`${before.path} UID ${uid} (message ${m.xid}) lost`)
    }
  }
  for (const [uv, b] of prev) if (!next.has(uv) && !fx.deleted.has(uv)) f.push(`mailbox ${b.path} vanished`)
  return f
}

export interface Credentials {
  user: string
  pass: string
  /** LMTP recipient that lands in INBOX */
  rcpt: string
}

export async function login(port: number, c: Credentials): Promise<RawImap> {
  const s = new RawImap(port)
  await s.greeting
  await s.run(`LOGIN ${c.user} ${c.pass}`)
  await s.run('ENABLE CONDSTORE')
  return s
}

export async function snapshot(port: number, c: Credentials): Promise<Snapshot> {
  const s = await login(port, c)
  const snap: Snapshot = new Map()
  for (const line of await s.run('LIST "" "*"')) {
    const m = line.match(/^\* LIST \(([^)]*)\) "\/" "?([^"]+)"?$/)
    if (!m || (m[1] as string).includes('\\Noselect')) continue
    const ex = (await s.run(`EXAMINE "${m[2]}"`)).join('\n')
    const num = (re: RegExp) => Number(ex.match(re)?.[1])
    const box: Box = {
      path: m[2] as string,
      uidnext: num(/UIDNEXT (\d+)/),
      hms: num(/HIGHESTMODSEQ (\d+)/),
      msgs: new Map(),
    }
    if (!/\* 0 EXISTS/.test(ex)) {
      for (const l of await s.run('UID FETCH 1:* (UID MODSEQ FLAGS BODY.PEEK[HEADER.FIELDS (X-Id)])')) {
        const uid = l.match(/UID (\d+)/)
        if (!l.startsWith('*') || !uid) continue
        const flags = (l.match(/FLAGS \(([^)]*)\)/)?.[1] ?? '')
          .split(' ')
          .filter((x) => x && x !== '\\Recent')
          .sort()
          .join(' ')
        box.msgs.set(Number(uid[1]), {
          xid: l.match(/X-Id: (\d+)/i)?.[1] ?? '?',
          modseq: Number(l.match(/MODSEQ \((\d+)\)/)?.[1]),
          flags,
        })
      }
    }
    snap.set(num(/UIDVALIDITY (\d+)/), box)
  }
  s.close()
  return snap
}

export type Op =
  | { t: 'append'; box: number; flags: number[] }
  | { t: 'lmtp' }
  | { t: 'store'; box: number; uid: number; mode: '+' | '-' | ''; flags: number[] }
  | { t: 'fetch'; box: number; uid: number }
  | { t: 'copy' | 'move'; box: number; uid: number; to: number }
  | { t: 'expunge'; box: number; uid: number }
  | { t: 'pipeline'; box: number; uid: number; flags: number[]; undo: boolean }
export type Solo = { t: 'create' | 'delete'; box: number } | { t: 'rename'; box: number; to: number } | { t: 'restart' }
export type Step = { solo: Solo } | { ops: Op[] }

export const NAMES = ['INBOX', 'Archive', 'Trash', 'F1', 'F2', 'F1/sub']
export const FLAGS = ['\\Seen', '\\Flagged', '\\Answered', '$Label1', '$Label2']

export function stepArbitrary(maxSteps = 30): fc.Arbitrary<Step[]> {
  const n = fc.nat(50)
  const box = fc.nat(NAMES.length - 1)
  const flags = fc.uniqueArray(fc.nat(FLAGS.length - 1), { maxLength: 3 })
  const op: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ t: fc.constant('append' as const), box, flags }),
    fc.record({ t: fc.constant('lmtp' as const) }),
    fc.record({
      t: fc.constant('store' as const),
      box,
      uid: n,
      mode: fc.constantFrom('+' as const, '-' as const, '' as const),
      flags,
    }),
    fc.record({ t: fc.constant('fetch' as const), box, uid: n }),
    fc.record({ t: fc.constantFrom('copy' as const, 'move' as const), box, uid: n, to: box }),
    fc.record({ t: fc.constant('expunge' as const), box, uid: n }),
    fc.record({ t: fc.constant('pipeline' as const), box, uid: n, flags, undo: fc.boolean() }),
  )
  const solo: fc.Arbitrary<Solo> = fc.oneof(
    fc.record({ t: fc.constantFrom('create' as const, 'delete' as const), box }),
    fc.record({ t: fc.constant('rename' as const), box, to: box }),
    fc.record({ t: fc.constant('restart' as const) }),
  )
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 5, arbitrary: fc.record({ ops: fc.array(op, { minLength: 1, maxLength: 3 }) }) },
    { weight: 1, arbitrary: fc.record({ solo }) },
  )
  return fc.array(step, { minLength: 1, maxLength: maxSteps })
}

/** a running server; `restart` keeps its data */
export interface ImapSystem {
  imapPort: number
  lmtpPort: number
  restart(): Promise<ImapSystem>
  close(): Promise<void>
}

const flagList = (list: number[]) => list.map((i) => FLAGS[i]).join(' ')
const pick = <T>(list: T[], n: number): T | undefined => list[n % list.length]

/** three concurrent sessions per step (08 §8 model-based session tests); `start` gives a server with an empty account */
export function imapModelSpec(
  start: () => Promise<ImapSystem>,
  c: Credentials,
  maxSteps = 30,
): ModelSpec<ImapSystem, Snapshot, Step, Effects> {
  const everUv = new Set<number>()
  let xid = 0
  let first = true
  return {
    start: async () => {
      everUv.clear()
      first = true
      return start()
    },
    stop: (sys) => sys.close(),
    snapshot: async (sys) => {
      const snap = await snapshot(sys.imapPort, c)
      if (first) for (const uv of snap.keys()) everUv.add(uv)
      first = false
      return snap
    },
    steps: stepArbitrary(maxSteps),
    check: (prev, next, fx) => checkTransition(prev, next, fx, everUv),
    apply: async (sys, s, prev) => {
      const fx = newEffects()
      const uvOf = (path: string) => [...prev].find(([, b]) => b.path === path)?.[0]
      const arrive = (uv: number | undefined, id: string) => {
        if (uv !== undefined) fx.arrivals.set(uv, [...(fx.arrivals.get(uv) ?? []), id])
      }
      if ('solo' in s) {
        const o = s.solo
        if (o.t === 'restart') {
          fx.restarted = true
          return { sys: await sys.restart(), effects: fx }
        }
        const conn = await login(sys.imapPort, c)
        const path = NAMES[o.box] as string
        if (o.t === 'create') await conn.run(`CREATE "${path}"`)
        if (o.t === 'delete') {
          const uv = uvOf(path)
          const r = await conn.run(`DELETE "${path}"`)
          if (uv !== undefined && r.at(-1)?.includes(' OK')) fx.deleted.add(uv)
        }
        if (o.t === 'rename') {
          const r = await conn.run(`RENAME "${path}" "${NAMES[o.to]}"`)
          fx.renamed = true
          const inboxUv = uvOf('INBOX') as number
          const inbox = prev.get(inboxUv) as Box
          if (path === 'INBOX' && r.at(-1)?.includes(' OK')) {
            fx.inboxTo = { path: NAMES[o.to] as string, xids: [...inbox.msgs.values()].map((m) => m.xid).sort() }
            for (const uid of inbox.msgs.keys()) fx.removed.add(key(inboxUv, uid))
          }
        }
        conn.close()
        return { sys, effects: fx }
      }
      const sessions = await Promise.all(s.ops.map(() => login(sys.imapPort, c)))
      await Promise.all(
        s.ops.map(async (o, i) => {
          const conn = sessions[i] as RawImap
          if (o.t === 'lmtp') {
            const id = String(++xid)
            arrive(uvOf('INBOX'), id)
            await lmtpSend(sys.lmtpPort, [c.rcpt], `X-Id: ${id}\r\nSubject: lmtp ${id}\r\n\r\nbody\r\n`)
            return
          }
          const path = NAMES[o.box] as string
          const uv = uvOf(path)
          if (o.t === 'append') {
            const id = String(++xid)
            arrive(uv, id)
            await conn.run(
              `APPEND "${path}" (${flagList(o.flags)})`,
              `X-Id: ${id}\r\nSubject: append ${id}\r\n\r\nbody\r\n`,
            )
            return
          }
          const sel = await conn.run(`SELECT "${path}"`)
          if (uv === undefined || !sel.at(-1)?.includes(' OK')) return
          const box = prev.get(uv) as Box
          const uid = pick([...box.msgs.keys()], o.uid) ?? 1
          const msg = box.msgs.get(uid)
          fx.touched.add(key(uv, uid))
          if (o.t === 'store') await conn.run(`UID STORE ${uid} ${o.mode}FLAGS (${flagList(o.flags)})`)
          if (o.t === 'fetch') await conn.run(`UID FETCH ${uid} BODY[]`)
          if (o.t === 'copy' || o.t === 'move') {
            // a UID the last snapshot did not have may be a concurrent APPEND's, whose copy the model cannot name
            if (!msg) return
            arrive(uvOf(NAMES[o.to] as string), msg.xid)
            if (o.t === 'move') fx.removed.add(key(uv, uid))
            await conn.run(`UID ${o.t.toUpperCase()} ${uid} "${NAMES[o.to]}"`)
          }
          if (o.t === 'pipeline') {
            // one chunk, so one event-loop turn: the server sees a flag change and an append together
            const id = String(++xid)
            arrive(uv, id)
            await conn.pipeline([
              { command: `UID STORE ${uid} +FLAGS (${flagList(o.flags)} \\Answered)` },
              { command: `APPEND "${path}"`, literal: `X-Id: ${id}\r\nSubject: pipelined ${id}\r\n\r\nbody\r\n` },
              ...(o.undo ? [{ command: `UID STORE ${uid} -FLAGS (\\Answered)` }] : []),
            ])
          }
          if (o.t === 'expunge') {
            fx.removed.add(key(uv, uid))
            await conn.run(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`)
            await conn.run(`UID EXPUNGE ${uid}`)
          }
        }),
      )
      for (const conn of sessions) conn.close()
      return { sys, effects: fx }
    },
  }
}
