import fc from 'fast-check'
import { parseArgs } from 'node:util'
import { RawImap } from '../clients/imap-raw.ts'
import type { Writer } from '../../tools/lib/process.ts'

/**
 * Untagged-response timing across sessions (08 §8 model-based session tests). Several sessions select one mailbox;
 * random APPEND/COPY/STORE/EXPUNGE/MOVE/FETCH/SEARCH/NOOP/IDLE/re-SELECT steps run one at a time from random
 * sessions, and every untagged response each session receives is replayed against its view of the mailbox:
 *   - EXISTS never shrinks the view; FETCH names only a sequence number the session has been told about
 *     (EXISTS before any FETCH of a new message), and a FETCH's UID matches the slot it lands in;
 *   - EXPUNGE and VANISHED name a message of the view that is really gone, never while answering FETCH, STORE or
 *     SEARCH, and never with no command in progress (RFC 9051 section 7.5.1, RFC 7162 section 3.2.10.2);
 *   - a QRESYNC session gets VANISHED and never EXPUNGE; a plain session never VANISHED; once CONDSTORE or QRESYNC
 *     is on, every FETCH not answering a FETCH carries MODSEQ (and UID under QRESYNC, RFC 7162 section 3.2.4);
 *   - a message's MODSEQ never drops in one session, and its flags never change without a higher MODSEQ;
 *   - a FETCH answer shows the flags the model expects; IDLE pushes EXISTS for a new message;
 *   - after NOOP, and after a QRESYNC re-SELECT with VANISHED (EARLIER), the view equals the model.
 * The reference model is exact because steps run one at a time; only the delivery of updates to other sessions
 * is left to the server.
 */
export type Kind = 'plain' | 'condstore' | 'qresync'
export const KINDS: Kind[] = ['plain', 'condstore', 'qresync', 'qresync']
export const MODEL_FLAGS = ['\\Seen', '\\Flagged', '\\Answered', '$Label1']

export type Action =
  | { t: 'append'; flags: number[] }
  | { t: 'copy' | 'move' | 'expunge'; pick: number; uid: boolean }
  | { t: 'store'; pick: number; uid: boolean; mode: '+' | '-' | ''; flags: number[]; silent: boolean }
  | { t: 'fetch'; pick: number; uid: boolean; all: boolean }
  | { t: 'search'; uid: boolean }
  | { t: 'noop' }
  | { t: 'reselect' }
export type SessionStep = { s: number; a: Action } | { s: number; idle: { s: number; a: Action } }

export function sessionSteps(sessions: number, maxSteps: number): fc.Arbitrary<SessionStep[]> {
  const s = fc.nat(sessions - 1)
  const pick = fc.nat(1000)
  const flags = fc.uniqueArray(fc.nat(MODEL_FLAGS.length - 1), { maxLength: 2 })
  const change: fc.Arbitrary<Action> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ t: fc.constant('append' as const), flags }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('copy' as const), pick, uid: fc.constant(true) }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('expunge' as const), pick, uid: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('move' as const), pick, uid: fc.boolean() }) },
    {
      weight: 3,
      arbitrary: fc.record({
        t: fc.constant('store' as const),
        pick,
        uid: fc.boolean(),
        mode: fc.constantFrom('+' as const, '-' as const, '' as const),
        flags,
        silent: fc.boolean(),
      }),
    },
  )
  const action: fc.Arbitrary<Action> = fc.oneof(
    { weight: 6, arbitrary: change },
    {
      weight: 2,
      arbitrary: fc.record({ t: fc.constant('fetch' as const), pick, uid: fc.boolean(), all: fc.boolean() }),
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('search' as const), uid: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('noop' as const) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant('reselect' as const) }) },
  )
  const step: fc.Arbitrary<SessionStep> = fc.oneof(
    { weight: 8, arbitrary: fc.record({ s, a: action }) },
    { weight: 2, arbitrary: fc.record({ s, idle: fc.record({ s, a: change }) }) },
  )
  return fc.array(step, { minLength: 1, maxLength: maxSteps, size: 'max' })
}

/** what a session's current command lets the server send (RFC 9051 section 7.5.1) */
export type Context = 'none' | 'seq' | 'uid' | 'other' | 'idle'

export interface View {
  kind: Kind
  conn: RawImap
  /** UID per sequence number; null until a FETCH names it */
  slots: (number | null)[]
  /** per UID: the last MODSEQ and the flags seen with it (null: a FETCH with MODSEQ alone, e.g. after STORE .SILENT) */
  seen: Map<number, { modseq: number; flags: string | null }>
  uidvalidity: number
  highestModseq: number
}

/** \Recent is per session; Dovecot sets $HasAttachment/$HasNoAttachment itself */
const flagKey = (list: Iterable<string>) =>
  [...list]
    .filter((f) => f !== '\\Recent' && !/^\$Has(No)?Attachment$/.test(f))
    .sort()
    .join(' ')

export class SessionModel {
  live = new Map<number, Set<string>>()
  ever = new Set<number>()
  views: View[] = []
  failures: string[] = []
  log: string[] = []
  /** how long an IDLE session waits for the EXISTS push of a new message; 0 skips that check (Dovecot pushes later) */
  idlePushMs = 15_000
  #idle = 0

  readonly port: number
  readonly user: string
  readonly pass: string
  readonly mailbox: string
  readonly kinds: Kind[]

  constructor(port: number, user: string, pass: string, mailbox: string, kinds: Kind[] = KINDS) {
    this.port = port
    this.user = user
    this.pass = pass
    this.mailbox = mailbox
    this.kinds = kinds
  }

  fail(v: View, what: string): void {
    this.failures.push(`session ${this.views.indexOf(v)} (${v.kind}): ${what}`)
  }

  async open(): Promise<void> {
    const first = await this.#login()
    await this.#run(first, `CREATE "${this.mailbox}"`)
    first.close()
    for (const kind of this.kinds) {
      const conn = await this.#login()
      const v: View = { kind, conn, slots: [], seen: new Map(), uidvalidity: 0, highestModseq: 0 }
      this.views.push(v)
      if (kind !== 'plain') await this.#run(conn, `ENABLE ${kind === 'qresync' ? 'QRESYNC' : 'CONDSTORE'}`)
      await this.#select(v, false)
    }
  }

  close(): void {
    for (const v of this.views) v.conn.close()
  }

  async #login(): Promise<RawImap> {
    const c = new RawImap(this.port)
    await c.greeting
    await this.#run(c, `LOGIN ${this.user} ${this.pass}`)
    return c
  }

  async #run(c: RawImap, command: string): Promise<string[]> {
    const lines = await c.run(command)
    this.log.push(`C: ${command}`, ...lines.map((l) => `S: ${l}`))
    if (/^T\d+ BAD/.test(lines.at(-1) as string)) throw new Error(`BAD for ${command}: ${lines.at(-1)}`)
    return lines
  }

  /** runs one command in a session; lines that came before it were sent with no command in progress */
  async #command(v: View, command: string, ctx: Context): Promise<string[]> {
    await new Promise((r) => setImmediate(r))
    this.observe(v, v.conn.drain(), 'none')
    const lines = await this.#run(v.conn, command)
    this.observe(v, lines.slice(0, -1), ctx)
    return lines
  }

  #known(v: View): number[] {
    return v.slots.filter((u): u is number => u !== null)
  }

  #remove(v: View, uid: number, how: string): void {
    const at = v.slots.indexOf(uid)
    if (at >= 0) {
      if (this.live.has(uid)) this.fail(v, `${how} of live UID ${uid}`)
      v.slots.splice(at, 1)
      return
    }
    // an unnamed slot between the known neighbours must be the one (RFC 7162 section 3.2.10.2: only visible UIDs)
    let lo = 0
    for (let i = 0; i < v.slots.length; i++) {
      const s = v.slots[i]
      if (s !== null && s !== undefined && s < uid) lo = i + 1
    }
    let i = lo
    while (i < v.slots.length && v.slots[i] === null) i++
    if (i === lo || !this.ever.has(uid) || this.live.has(uid))
      this.fail(v, `${how} of UID ${uid}, which the session cannot see or which is still live`)
    else v.slots.splice(lo, 1)
  }

  /** `own` collects the flags of FETCH lines answering this FETCH or STORE; `fetching` exempts a FETCH's answers */
  observe(v: View, lines: string[], ctx: Context, own?: Map<number, string>, fetching = false): void {
    for (const line of lines) {
      let m = line.match(/^\* (\d+) EXISTS$/)
      if (m) {
        const n = Number(m[1])
        if (n < v.slots.length) this.fail(v, `EXISTS ${n} below the ${v.slots.length} messages it was told about`)
        while (v.slots.length < n) v.slots.push(null)
        continue
      }
      m = line.match(/^\* (\d+) EXPUNGE$/)
      if (m) {
        const n = Number(m[1])
        if (v.kind === 'qresync') this.fail(v, `EXPUNGE after ENABLE QRESYNC: ${line}`)
        if (ctx === 'none' || ctx === 'seq')
          this.fail(
            v,
            `EXPUNGE ${ctx === 'none' ? 'with no command in progress' : 'answering FETCH/STORE/SEARCH'}: ${line}`,
          )
        if (n < 1 || n > v.slots.length) {
          this.fail(v, `EXPUNGE ${n} outside 1:${v.slots.length}`)
          continue
        }
        const uid = v.slots[n - 1]
        if (uid !== null && uid !== undefined && this.live.has(uid)) this.fail(v, `EXPUNGE ${n} of live UID ${uid}`)
        v.slots.splice(n - 1, 1)
        continue
      }
      m = line.match(/^\* VANISHED (\(EARLIER\) )?([\d:,]+)$/)
      if (m) {
        const uids = expand(m[2] as string)
        if (m[1]) {
          for (const u of uids) if (this.live.has(u)) this.fail(v, `VANISHED (EARLIER) names live UID ${u}`)
          continue
        }
        if (v.kind !== 'qresync') this.fail(v, `VANISHED without QRESYNC: ${line}`)
        if (ctx === 'none' || ctx === 'seq')
          this.fail(v, `VANISHED ${ctx === 'none' ? 'with no command in progress' : 'answering FETCH/STORE/SEARCH'}`)
        for (const u of uids) this.#remove(v, u, 'VANISHED')
        continue
      }
      m = line.match(/^\* (\d+) FETCH \((.*)\)$/)
      if (m) this.#fetchLine(v, Number(m[1]), m[2] as string, own, fetching)
    }
  }

  #fetchLine(v: View, seq: number, items: string, own: Map<number, string> | undefined, fetching: boolean): void {
    if (seq < 1 || seq > v.slots.length) {
      this.fail(v, `FETCH ${seq} before EXISTS announced it (view has ${v.slots.length})`)
      return
    }
    const uidM = items.match(/(?:^| )UID (\d+)/)
    const modM = items.match(/MODSEQ \((\d+)\)/)
    const flagsM = items.match(/FLAGS \(([^)]*)\)/)
    if (!fetching && v.kind !== 'plain' && !modM)
      this.fail(v, `FETCH not answering a FETCH without MODSEQ: ${seq} ${items}`)
    if (!fetching && v.kind === 'qresync' && !uidM)
      this.fail(v, `FETCH not answering a FETCH without UID under QRESYNC: ${seq} ${items}`)
    let uid = v.slots[seq - 1] ?? null
    if (uidM) {
      const u = Number(uidM[1])
      if (uid !== null && uid !== u) this.fail(v, `FETCH ${seq} says UID ${u}, the session has UID ${uid} there`)
      if (uid === null) {
        const before = v.slots.slice(0, seq - 1).filter((x): x is number => x !== null)
        const after = v.slots.slice(seq).filter((x): x is number => x !== null)
        if (!this.ever.has(u) || before.some((x) => x >= u) || after.some((x) => x <= u))
          this.fail(v, `FETCH ${seq} UID ${u} does not fit between its neighbours`)
        v.slots[seq - 1] = u
      }
      uid = u
    }
    if (uid === null) return
    const flags = flagsM ? flagKey((flagsM[1] as string).split(' ').filter(Boolean)) : undefined
    if (modM) {
      const modseq = Number(modM[1])
      const last = v.seen.get(uid)
      if (last && modseq < last.modseq) this.fail(v, `UID ${uid} MODSEQ dropped ${last.modseq} -> ${modseq}`)
      if (last?.flags != null && flags !== undefined && modseq === last.modseq && flags !== last.flags)
        this.fail(v, `UID ${uid} flags changed (${last.flags} -> ${flags}) at the same MODSEQ ${modseq}`)
      if (!last || modseq > last.modseq) v.seen.set(uid, { modseq, flags: flags ?? null })
      else if (modseq === last.modseq && last.flags === null && flags !== undefined) last.flags = flags
    }
    if (own && flags !== undefined) own.set(uid, flags)
  }

  /** the model's view of the mailbox must be the session's after NOOP and a full FETCH */
  async #sync(v: View, why: string): Promise<void> {
    await this.#command(v, 'NOOP', 'other')
    if (v.slots.length)
      await this.#fetch(v, `FETCH 1:* (UID FLAGS${v.kind === 'plain' ? '' : ' MODSEQ'})`, 'seq', 'all', true)
    const want = [...this.live.keys()].sort((a, b) => a - b)
    if (JSON.stringify(v.slots) !== JSON.stringify(want))
      this.fail(v, `after ${why} the view is ${JSON.stringify(v.slots)}, the mailbox ${JSON.stringify(want)}`)
  }

  /** a FETCH or STORE: the last FETCH line for each addressed UID must show the model's flags */
  async #fetch(v: View, command: string, ctx: Context, addressed: number[] | 'all', fetching: boolean): Promise<void> {
    const own = new Map<number, string>()
    await new Promise((r) => setImmediate(r))
    this.observe(v, v.conn.drain(), 'none')
    const lines = await this.#run(v.conn, command)
    this.observe(v, lines.slice(0, -1), ctx, own, fetching)
    for (const [uid, flags] of own) {
      const want = this.live.get(uid)
      if (want && (addressed === 'all' || addressed.includes(uid)) && flagKey(want) !== flags)
        this.fail(v, `${command} shows UID ${uid} with (${flags}), the model has (${flagKey(want)})`)
    }
  }

  async #select(v: View, resync: boolean): Promise<void> {
    const before = this.#known(v)
    const param =
      resync && v.kind === 'qresync' && v.uidvalidity
        ? ` (QRESYNC (${v.uidvalidity} ${v.highestModseq}${before.length ? ` ${before.join(',')}` : ''}))`
        : ''
    await new Promise((r) => setImmediate(r))
    this.observe(v, v.conn.drain(), 'none')
    const lines = await this.#run(v.conn, `SELECT "${this.mailbox}"${param}`)
    const closed = lines.findIndex((l) => /^\* OK \[CLOSED\]/.test(l))
    if (closed >= 0) this.observe(v, lines.slice(0, closed), 'other')
    v.slots = []
    const rest = lines.slice(closed + 1, -1)
    v.uidvalidity = Number(rest.join('\n').match(/UIDVALIDITY (\d+)/)?.[1] ?? 0)
    v.highestModseq = Number(rest.join('\n').match(/HIGHESTMODSEQ (\d+)/)?.[1] ?? 0)
    if (param) {
      const vanished = new Set(rest.flatMap((l) => expand(l.match(/^\* VANISHED \(EARLIER\) ([\d:,]+)$/)?.[1] ?? '')))
      for (const uid of before)
        if (!this.live.has(uid) && !vanished.has(uid))
          this.fail(v, `QRESYNC re-SELECT did not report expunged UID ${uid}`)
    }
    this.observe(v, rest, 'other')
    if (resync) await this.#sync(v, param ? 'QRESYNC re-SELECT' : 're-SELECT')
  }

  #target(v: View, pick: number): { uid: number; seq: number } | null {
    const known = this.#known(v)
    if (!known.length) return null
    const uid = known[pick % known.length] as number
    return { uid, seq: v.slots.indexOf(uid) + 1 }
  }

  async step(step: SessionStep): Promise<void> {
    if ('idle' in step) return this.#idleStep(step.s, step.idle)
    const v = this.views[step.s] as View
    const a = step.a
    const ms = v.kind === 'plain' ? '' : ' MODSEQ'
    if (a.t === 'append') {
      const flags = a.flags.map((i) => MODEL_FLAGS[i] as string)
      const body = `Subject: model\r\nX-Seq: ${this.ever.size}\r\n\r\nbody\r\n`
      await new Promise((r) => setImmediate(r))
      this.observe(v, v.conn.drain(), 'none')
      // LITERAL+: a command is not in progress until its literal is received (RFC 9051 section 7.5.1)
      const lines = await v.conn.pipeline([{ command: `APPEND "${this.mailbox}" (${flags.join(' ')})`, literal: body }])
      this.log.push(`C: APPEND (${flags.join(' ')})`, ...lines.map((l) => `S: ${l}`))
      const uid = Number(lines.at(-1)?.match(/APPENDUID \d+ (\d+)/)?.[1])
      if (!uid) throw new Error(`APPEND failed: ${lines.at(-1)}`)
      this.live.set(uid, new Set(flags))
      this.ever.add(uid)
      this.observe(v, lines.slice(0, -1), 'other')
      return
    }
    if (a.t === 'noop') return this.#sync(v, 'NOOP')
    if (a.t === 'reselect') return this.#select(v, true)
    if (a.t === 'search') {
      const lines = await this.#command(v, a.uid ? 'UID SEARCH ALL' : 'SEARCH ALL', a.uid ? 'uid' : 'seq')
      const found = (lines.find((l) => l.startsWith('* SEARCH')) ?? '').split(' ').slice(2).map(Number)
      if (a.uid) {
        for (const u of this.#known(v))
          if (this.live.has(u) && !found.includes(u)) this.fail(v, `UID SEARCH ALL misses live UID ${u}`)
      } else {
        for (const n of found)
          if (n < 1 || n > v.slots.length) this.fail(v, `SEARCH ALL returned ${n} outside 1:${v.slots.length}`)
        v.slots.forEach((u, i) => {
          if (u !== null && this.live.has(u) && !found.includes(i + 1))
            this.fail(v, `SEARCH ALL misses ${i + 1} (live UID ${u})`)
        })
      }
      return
    }
    if (a.t === 'fetch') {
      const t = this.#target(v, a.pick)
      const set = a.all || !t ? '1:*' : String(a.uid ? t.uid : t.seq)
      if (!v.slots.length) return
      return this.#fetch(
        v,
        `${a.uid ? 'UID ' : ''}FETCH ${set} (UID FLAGS${ms})`,
        a.uid ? 'uid' : 'seq',
        a.all || !t ? 'all' : [t.uid],
        true,
      )
    }
    const t = this.#target(v, a.pick)
    if (!t) return
    const id = a.uid
      ? `UID ${a.t === 'store' ? 'STORE' : a.t.toUpperCase()} ${t.uid}`
      : `${a.t === 'store' ? 'STORE' : a.t.toUpperCase()} ${t.seq}`
    const ctx: Context = a.uid ? 'uid' : 'seq'
    const msg = this.live.get(t.uid)
    if (a.t === 'store') {
      const flags = a.flags.map((i) => MODEL_FLAGS[i] as string)
      if (msg) {
        if (a.mode === '+') for (const f of flags) msg.add(f)
        else if (a.mode === '-') for (const f of flags) msg.delete(f)
        else this.live.set(t.uid, new Set(flags))
      }
      await this.#fetch(v, `${id} ${a.mode}FLAGS${a.silent ? '.SILENT' : ''} (${flags.join(' ')})`, ctx, [t.uid], false)
      return
    }
    if (a.t === 'copy') {
      const lines = await this.#command(v, `UID COPY ${t.uid} "${this.mailbox}"`, 'uid')
      const uid = Number(lines.at(-1)?.match(/COPYUID \d+ \d+ (\d+)/)?.[1])
      if (msg && !uid) this.fail(v, `COPY of live UID ${t.uid} gave no COPYUID: ${lines.at(-1)}`)
      if (uid) {
        this.live.set(uid, new Set(msg))
        this.ever.add(uid)
      }
      return
    }
    if (a.t === 'move') {
      this.live.delete(t.uid)
      await this.#command(v, `${a.uid ? 'UID ' : ''}MOVE ${a.uid ? t.uid : t.seq} INBOX`, 'other')
      return
    }
    // a seq-based STORE before EXPUNGE: the STORE must not expunge, the EXPUNGE then may
    msg?.add('\\Deleted')
    await this.#fetch(
      v,
      `${a.uid ? `UID STORE ${t.uid}` : `STORE ${t.seq}`} +FLAGS.SILENT (\\Deleted)`,
      ctx,
      [t.uid],
      false,
    )
    this.live.delete(t.uid)
    await this.#command(v, a.uid ? `UID EXPUNGE ${t.uid}` : 'EXPUNGE', 'other')
  }

  async #idleStep(s: number, inner: { s: number; a: Action }): Promise<void> {
    const v = this.views[s] as View
    const other = inner.s === s ? (s + 1) % this.views.length : inner.s
    await new Promise((r) => setImmediate(r))
    this.observe(v, v.conn.drain(), 'none')
    const tag = `I${++this.#idle}`
    v.conn.socket.write(`${tag} IDLE\r\n`)
    const pushed: string[] = []
    for (;;) {
      const line = await v.conn.waitLine(15_000)
      if (line === null) throw new Error('no IDLE continuation')
      if (line.startsWith('+')) break
      pushed.push(line)
    }
    const before = this.ever.size
    await this.step({ s: other, a: inner.a })
    // A new message must be pushed: wait for its EXISTS, bounded only as a failure. Other pushes may come after DONE.
    if (this.idlePushMs && this.ever.size > before)
      for (let line = await v.conn.waitLine(this.idlePushMs); line !== null; ) {
        pushed.push(line)
        if (/^\* \d+ EXISTS$/.test(line)) break
        line = await v.conn.waitLine(this.idlePushMs)
      }
    for (let line = await v.conn.waitLine(50); line !== null; line = await v.conn.waitLine(50)) pushed.push(line)
    v.conn.socket.write('DONE\r\n')
    for (;;) {
      const line = await v.conn.waitLine(15_000)
      if (line === null) throw new Error('no IDLE completion')
      if (line.startsWith(`${tag} `)) break
      pushed.push(line)
    }
    this.log.push(`C: ${tag} IDLE (session ${s}) around session ${other}`, ...pushed.map((l) => `S: ${l}`))
    if (this.idlePushMs && this.ever.size > before && !pushed.some((l) => /^\* \d+ EXISTS$/.test(l)))
      this.fail(v, 'IDLE did not push EXISTS for a new message')
    this.observe(v, pushed, 'idle')
  }

  async finish(): Promise<void> {
    for (const v of this.views) await this.#sync(v, 'the last step')
  }
}

export function expand(set: string): number[] {
  return set
    .split(',')
    .filter(Boolean)
    .flatMap((part) => {
      const [a, b] = part.split(':').map(Number) as [number, number | undefined]
      if (b === undefined) return [a]
      const [lo, hi] = a <= b ? [a, b] : [b, a]
      return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
    })
}

export interface SessionModelOptions {
  port: number
  user: string
  pass: string
  numRuns?: number
  maxSteps?: number
  seed?: number
  kinds?: Kind[]
  idlePushMs?: number
  /** false stops at the first counterexample */
  shrink?: boolean
}

/** one fresh mailbox per run, so a run (and fast-check's shrinking) needs no fresh server */
export async function runSessionModel(o: SessionModelOptions): Promise<{ runs: number; steps: number }> {
  let runs = 0
  let steps = 0
  const kinds = o.kinds ?? KINDS
  const tag = `${process.pid}-${Date.now().toString(36)}`
  await fc.assert(
    fc.asyncProperty(sessionSteps(kinds.length, o.maxSteps ?? 30), async (list) => {
      const model = new SessionModel(o.port, o.user, o.pass, `model-${tag}-${++runs}`, kinds)
      if (o.idlePushMs !== undefined) model.idlePushMs = o.idlePushMs
      try {
        await model.open()
        for (const step of list) {
          await model.step(step)
          steps++
          if (model.failures.length) break
        }
        if (!model.failures.length) await model.finish()
      } finally {
        model.close()
      }
      if (model.failures.length)
        throw new Error(`${model.failures.join('\n')}\n--- transcript tail\n${model.log.slice(-40).join('\n')}`)
    }),
    { numRuns: o.numRuns ?? 20, endOnFailure: o.shrink === false, ...(o.seed === undefined ? {} : { seed: o.seed }) },
  )
  return { runs, steps }
}

/**
 * usage: node conformance/model/sessions.ts --port 23143 [--user imaptest --pass pass] [--runs 200 --steps 30]
 *   [--seed 1] [--idle-push-ms 15000 (0: no IDLE push check)]
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '143' },
      user: { type: 'string', default: 'imaptest' },
      pass: { type: 'string', default: 'pass' },
      runs: { type: 'string', default: '200' },
      steps: { type: 'string', default: '30' },
      seed: { type: 'string' },
      'idle-push-ms': { type: 'string', default: '15000' },
    },
  })
  const opts = {
    port: Number(values.port),
    user: values.user,
    pass: values.pass,
    numRuns: Number(values.runs),
    maxSteps: Number(values.steps),
    idlePushMs: Number(values['idle-push-ms']),
    ...(values.seed === undefined ? {} : { seed: Number(values.seed) }),
  }
  try {
    const r = await runSessionModel(opts)
    out.write(`${JSON.stringify({ ok: true, ...r })}\n`)
    return 0
  } catch (err) {
    // fast-check puts the shrunk counterexample in the message and the broken invariant in `cause`
    out.write(`${(err as Error).message}\n${String((err as Error).cause)}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
