import fs from 'node:fs'
import { Session } from 'node:inspector/promises'
import os from 'node:os'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { AccountId, ListenerName, MailboxId } from 'haraka/core'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createImapHandler } from '#suite/imap/index'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  type AppendInput,
  type BlobStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type MailStoreDriver,
  type SearchIndex,
  type StoreService,
} from 'haraka-suite/store'
import { createFts5SearchIndex, startFts5Process } from '#suite/search-fts5/index'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import { createWireDriver, type RunningListener } from 'haraka/wire'
import { driverOptions, fixtureSasl } from '../../packages/kernel/suite/test/imap/support/fixtures.ts'
import { textLogger } from '../smtp/log.ts'
import { type CommandResult, forkedClient, inlineClient, type PerfClient } from './perf-client.ts'

/**
 * 08 §10 M4 budgets on a large mailbox: SELECT, `UID FETCH 1:* (FLAGS)` event-loop blocking, header SEARCH, and RSS
 * per idle and per selected session. Store, IMAP handler and listener share this process; the client runs in a child
 * process (`perf-client.ts`), so the event-loop and RSS numbers are the server's alone.
 *
 * usage: node conformance/imap/perf.ts --messages 100000 --store sqlite|memory [--data dir] [--port 23400]
 *   [--repeat 5] [--idle-sessions 200] [--selected-sessions 10] [--profile dir] [--keep]
 * `--data dir --keep` keeps the built mailbox; a later run with the same `--data` and `--messages` reuses it.
 */
export interface PerfOptions {
  readonly messages: number
  readonly store: 'sqlite' | 'memory'
  /** sqlite: the data directory, made under the OS tmp dir when null and removed afterwards unless `keep`. */
  readonly data: string | null
  readonly keep: boolean
  readonly port: number
  readonly repeat: number
  readonly idleSessions: number
  readonly selectedSessions: number
  /** Writes one `.cpuprofile` per measured command here (an extra, untimed run) and reports the top functions. */
  readonly profile: string | null
  readonly client: 'fork' | 'inline'
  /** The SearchIndex (08 §6.3): `fts5` in its own process, `fts5-inline` in this one, `none` scans. */
  readonly search: 'none' | 'fts5' | 'fts5-inline'
}

export interface LoopStats {
  /** monitorEventLoopDelay (1 ms resolution): the longest timer delay, ms. */
  readonly eldMaxMs: number
  readonly eldP99Ms: number
  /** A 1 ms setInterval: the longest gap beyond its period, ms. */
  readonly lagMaxMs: number
  /** Gaps of the 1 ms sampler longer than 5 ms beyond its period. */
  readonly blocksOver5ms: number
}

export interface CommandRun extends Omit<CommandResult, 'head'> {
  /** Server process CPU time (user + system) during the command: less sensitive to a loaded machine than wall time. */
  readonly cpuMs: number
  readonly loop: LoopStats
  /** Wall time of each AccountStore call made during the command (an iterable: until it is drained), ms. */
  readonly storeMs: Readonly<Record<string, number>>
}

export interface CommandReport {
  readonly name: string
  readonly command: string
  readonly head: readonly string[]
  readonly runs: readonly CommandRun[]
  readonly medianMs: number
  readonly medianCpuMs: number
  readonly maxBlockMs: number
  readonly profile?: ProfileSummary
}

export interface MemoryDelta {
  readonly sessions: number
  readonly rssBytes: number
  readonly heapBytes: number
  /** `external` (it includes array buffers): typed arrays, socket and stream buffers */
  readonly externalBytes: number
}

export interface Budget {
  readonly name: string
  readonly limit: string
  readonly measured: string
  readonly pass: boolean
}

export interface PerfReport {
  readonly machine: Readonly<Record<string, string | number>>
  readonly options: PerfOptions
  /** `reused`: a kept `--data` directory already held the mailbox, so nothing was built. */
  readonly build: {
    readonly messages: number
    readonly ms: number
    readonly msgPerSec: number
    readonly bytes: number
    readonly reused: boolean
  }
  readonly commands: readonly CommandReport[]
  readonly memory: {
    /** EXAMINE before any session selected the mailbox: every message is still rev1 `\Recent` to be claimed. */
    readonly examineFirstPerSession: MemoryDelta
    readonly idlePerSession: MemoryDelta
    readonly selectedPerSession: MemoryDelta
    readonly selectedAfterFetchPerSession: MemoryDelta
  }
  readonly budgets: readonly Budget[]
}

const USER = 'perf'
const PASS = 'perf'
const APPEND_BATCH = 500
const BLOB_PARALLEL = 128

const WORDS = (
  'invoice meeting quarterly report budget review schedule update project launch deadline proposal contract ' +
  'travel lunch offsite hiring design roadmap release feedback survey webinar newsletter security patch outage ' +
  'incident backup migration database server network storage license renewal payment receipt order shipping ' +
  'delivery customer support ticket question answer agenda minutes notes draft final approval request reminder ' +
  'holiday party birthday welcome farewell training workshop conference keynote'
).split(' ')
const FIRST =
  'Ada Ben Chloe Dmitri Elena Farid Grace Hiro Ines Jamal Kofi Lena Mateo Nadia Oskar Priya Quinn Rosa Sven Tomoko'.split(
    ' ',
  )
const LAST =
  'Abara Bianchi Chen Dubois Eriksen Fischer Garcia Haddad Ishikawa Jensen Kowalski Lindqvist Moreau Nakamura Okafor Petrov Quist Rossi Silva Tanaka'.split(
    ' ',
  )
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const START = Date.UTC(2021, 0, 1)
const SPAN_MS = 5 * 365 * 86_400_000

/** mulberry32: a small deterministic PRNG, so every run builds the same mailbox. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T
const pad = (n: number) => String(n).padStart(2, '0')

function rfc5322Date(ms: number): string {
  const d = new Date(ms)
  return `${DAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`
}

function paragraph(r: () => number, size: number): string {
  let out = ''
  let line = ''
  while (out.length + line.length < size) {
    line += `${pick(r, WORDS)} `
    if (line.length > 70) {
      out += `${line.trimEnd()}\r\n`
      line = ''
    }
  }
  return out + (line ? `${line.trimEnd()}\r\n` : '')
}

export interface GeneratedMessage {
  readonly bytes: Buffer
  readonly flags: readonly string[]
  readonly internalDate: number
}

/**
 * Message `i` of `total`: dates ascending over five years, 400 senders, subjects of 3–7 words, 1–20 KB (median 2 KB, mean 4 KB),
 * a fifth multipart/alternative, 80% `\Seen`, a few `\Flagged` and keywords. `Message-ID: <i.perf@example.test>`; the
 * body starts with `Ticket TK<i>X`, a term only that message has.
 */
export function generateMessage(i: number, total: number): GeneratedMessage {
  const r = rng(i * 2654435761)
  const date = START + Math.floor((i / total) * SPAN_MS)
  const first = pick(r, FIRST)
  const last = pick(r, LAST)
  const subject = Array.from({ length: 3 + Math.floor(r() * 5) }, () => pick(r, WORDS)).join(' ')
  const size = Math.floor(1024 * 20 ** (r() ** 2))
  const head =
    `From: "${first} ${last}" <${first.toLowerCase()}.${last.toLowerCase()}@example.org>\r\n` +
    `To: perf@example.test\r\n` +
    `Subject: ${r() < 0.3 ? 'Re: ' : ''}${subject}\r\n` +
    `Date: ${rfc5322Date(date)}\r\n` +
    `Message-ID: <${i}.perf@example.test>\r\n` +
    'MIME-Version: 1.0\r\n'
  let body: string
  if (r() < 0.2) {
    const text = `Ticket TK${i}X\r\n${paragraph(r, size / 2)}`
    body =
      'Content-Type: multipart/alternative; boundary="b1"\r\n\r\n' +
      `--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}` +
      `--b1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body><p>${text}</p></body></html>\r\n--b1--\r\n`
  } else body = `Content-Type: text/plain; charset=utf-8\r\n\r\nTicket TK${i}X\r\n${paragraph(r, size)}`
  const flags: string[] = []
  if (r() < 0.8) flags.push('\\Seen')
  if (r() < 0.05) flags.push('\\Flagged')
  if (r() < 0.02) flags.push('$Forwarded')
  return { bytes: Buffer.from(head + body), flags, internalDate: date + 60_000 }
}

/** Writes `total` generated messages into INBOX: blobs in parallel, one AccountStore.append per batch. */
export async function buildMailbox(st: AccountStore, inbox: MailboxId, total: number) {
  const t = performance.now()
  let bytes = 0
  for (let start = 1; start <= total; start += APPEND_BATCH) {
    const count = Math.min(APPEND_BATCH, total - start + 1)
    const inputs: AppendInput[] = new Array(count)
    let next = 0
    const writer = async () => {
      while (next < count) {
        const k = next++
        const m = generateMessage(start + k, total)
        const w = st.blobWriter()
        await w.write(m.bytes)
        inputs[k] = { blob: await w.commit(), flags: m.flags, internalDate: m.internalDate }
        bytes += m.bytes.length
      }
    }
    await Promise.all(Array.from({ length: BLOB_PARALLEL }, writer))
    await st.append(inbox, inputs, { protocol: 'admin', session: null })
  }
  const ms = performance.now() - t
  return { messages: total, ms, msgPerSec: (total / ms) * 1000, bytes, reused: false }
}

/** Both samplers over one command. */
export function loopProbe(): { stop(): LoopStats } {
  const h = monitorEventLoopDelay({ resolution: 1 })
  h.enable()
  let last = performance.now()
  let lagMax = 0
  let blocks = 0
  const gap = () => {
    const now = performance.now()
    const lag = now - last - 1
    last = now
    if (lag > lagMax) lagMax = lag
    if (lag > 5) blocks++
  }
  const timer = setInterval(gap, 1)
  return {
    stop() {
      gap()
      clearInterval(timer)
      h.disable()
      return {
        eldMaxMs: h.max / 1e6,
        eldP99Ms: h.percentile(99) / 1e6,
        lagMaxMs: Math.max(0, lagMax),
        blocksOver5ms: blocks,
      }
    },
  }
}

/** Wraps every AccountStore an open() returns so each call's wall time lands in `timings`. */
export function timedStore(service: StoreService, timings: Map<string, number>): StoreService {
  const wrap = (st: AccountStore): AccountStore =>
    new Proxy(st, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (typeof value !== 'function') return value
        const name = String(key)
        return (...args: unknown[]) => {
          const t = performance.now()
          const add = () => timings.set(name, (timings.get(name) ?? 0) + performance.now() - t)
          const result = value.apply(target, args)
          if (result instanceof Promise) return result.finally(add)
          if (result && typeof result[Symbol.asyncIterator] === 'function')
            return (async function* () {
              try {
                yield* result
              } finally {
                add()
              }
            })()
          add()
          return result
        }
      },
    })
  return { ...service, open: async (account, signal) => wrap(await service.open(account, signal)) }
}

const median = (xs: readonly number[]) => {
  const s = xs.toSorted((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

export interface CpuProfile {
  readonly nodes: readonly {
    readonly id: number
    readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }
  }[]
  readonly samples?: readonly number[]
  readonly timeDeltas?: readonly number[]
}

export interface ProfileSummary {
  readonly top: readonly { readonly fn: string; readonly selfMs: number }[]
  /**
   * The longest run of samples without `(idle)`, and what ran in it. Loop turns that follow each other without waiting
   * join into one run, so this bounds the longest block from above; the samplers measure the block itself.
   */
  readonly longestBusy: {
    readonly ms: number
    readonly top: readonly { readonly fn: string; readonly selfMs: number }[]
  }
}

const round1 = (x: number) => Math.round(x * 10) / 10

/** Self time per function over samples [from, to), top `n`. */
function selfTimes(profile: CpuProfile, from: number, to: number, n: number) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node.callFrame]))
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  const self = new Map<string, number>()
  for (let i = from; i < to; i++) {
    const f = byId.get(samples[i] as number)
    if (!f || f.url === 'node:inspector') continue
    const fn = `${f.functionName || '(anonymous)'} ${path.basename(f.url)}:${f.lineNumber + 1}`
    self.set(fn, (self.get(fn) ?? 0) + (deltas[i] ?? 0) / 1000)
  }
  return [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([fn, selfMs]) => ({ fn, selfMs: round1(selfMs) }))
}

export function summarizeProfile(profile: CpuProfile, n = 12): ProfileSummary {
  // the profiler's own Profiler.stop call is sampled too: it counts as idle, so it neither ranks nor joins a busy run
  const idle = new Set(
    profile.nodes
      .filter((node) => node.callFrame.functionName === '(idle)' || node.callFrame.url === 'node:inspector')
      .map((node) => node.id),
  )
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  let best = { ms: 0, from: 0, to: 0 }
  let start = 0
  let ms = 0
  for (let i = 0; i <= samples.length; i++) {
    if (i < samples.length && !idle.has(samples[i] as number)) {
      ms += (deltas[i] ?? 0) / 1000
      continue
    }
    if (ms > best.ms) best = { ms, from: start, to: i }
    start = i + 1
    ms = 0
  }
  return {
    top: selfTimes(profile, 0, samples.length, n),
    longestBusy: { ms: round1(best.ms), top: selfTimes(profile, best.from, best.to, 6) },
  }
}

let session: Session | null = null

/**
 * One inspector session for the life of the process, never disabled: `Profiler.disable` (also run on disconnect)
 * switches V8 to best-effort coverage, which loses the NODE_V8_COVERAGE counts of the test run.
 */
async function profilerSession(): Promise<Session> {
  if (!session) {
    session = new Session()
    session.connect()
    await session.post('Profiler.enable')
  }
  return session
}

const gc: () => void = (() => {
  v8.setFlagsFromString('--expose-gc')
  return vm.runInNewContext('gc') as () => void
})()

async function memorySnapshot() {
  for (let i = 0; i < 3; i++) {
    gc()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return process.memoryUsage()
}

function delta(a: NodeJS.MemoryUsage, b: NodeJS.MemoryUsage, sessions: number): MemoryDelta {
  const per = (x: number) => Math.round(x / sessions)
  return {
    sessions,
    rssBytes: per(b.rss - a.rss),
    heapBytes: per(b.heapUsed - a.heapUsed),
    externalBytes: per(b.external - a.external),
  }
}

/** Waits until the background indexer has applied every change; returns how long that took. */
async function caughtUp(index: SearchIndex, account: AccountId, st: AccountStore, inbox: MailboxId) {
  const started = performance.now()
  const target = (await st.status(inbox)).highestModseq
  while ((await index.watermark(account)) < target) await new Promise((r) => setTimeout(r, 200))
  return { catchUpMs: Math.round(performance.now() - started) }
}

async function listen(handler: ReturnType<typeof createImapHandler>, port: number): Promise<RunningListener> {
  const log = textLogger(() => {}, { scope: 'boot', origin: 'imap-perf' })
  for (let p = port; ; p++) {
    const options = driverOptions(p, {
      listener: { name: 'imap' as ListenerName, protocol: 'imap', host: '127.0.0.1', port: p, implicitTls: false },
    })
    try {
      return await createWireDriver().listen({ options, handler, reusePort: false, backlog: 511 }, log)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p >= port + 99) throw err
    }
  }
}

export async function runPerf(o: PerfOptions): Promise<PerfReport> {
  let driver: MailStoreDriver
  let blobs: BlobStore
  let dir: string | null = null
  if (o.store === 'memory') {
    driver = createMemoryDriver()
    blobs = createMemoryBlobStore()
  } else {
    dir = o.data ?? fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-imap-perf-'))
    driver = createSqliteDriver({ dir: path.join(dir, 'meta') })
    blobs = await createFsBlobStore({ dir: path.join(dir, 'blobs') })
  }
  const timings = new Map<string, number>()
  const searchDir =
    o.search === 'none' ? null : path.join(dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-imap-perf-')), 'search')
  if (o.store === 'memory' && searchDir) dir = path.dirname(searchDir)
  const search: (SearchIndex & { close(): Promise<void> }) | null =
    searchDir === null
      ? null
      : o.search === 'fts5'
        ? startFts5Process({ dir: searchDir })
        : createFts5SearchIndex({ dir: searchDir })
  const base = createStoreService({
    driver,
    blobs,
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...(search ? { search } : {}),
  })
  const store = timedStore(base, timings)
  const account = USER as AccountId
  await store.ensureAccount(account)
  const st = await base.open(account)
  const inbox = ((await st.mailboxes()).find((m) => m.name === 'INBOX') as { id: MailboxId }).id
  const present = (await st.status(inbox)).messages
  if (present !== 0 && present !== o.messages)
    throw new Error(`${dir} holds ${present} messages, not ${o.messages}: use another --data`)
  const build =
    present === 0
      ? await buildMailbox(st, inbox, o.messages)
      : { messages: present, ms: 0, msgPerSec: 0, bytes: 0, reused: true }
  const indexing = search ? await caughtUp(search, account, st, inbox) : null
  const handler = createImapHandler({
    store,
    sasl: fixtureSasl({ [USER]: PASS }, { plaintext: true }),
    settings: {
      loginRequiresTls: false,
      sessionsPerAccount: o.idleSessions + o.selectedSessions + 10,
      sessionsPerIp: o.idleSessions + o.selectedSessions + 10,
    },
  })
  const listener = await listen(handler, o.port)
  const client: PerfClient =
    o.client === 'fork' ? await forkedClient(listener.info.port) : inlineClient(listener.info.port)
  const profiler = o.profile ? await profilerSession() : null
  if (o.profile) fs.mkdirSync(o.profile, { recursive: true })
  try {
    const first = await client.connect(o.selectedSessions, USER, PASS)
    const f1 = await memorySnapshot()
    for (const c of first) await client.run(c, 'EXAMINE INBOX')
    const examineFirstPerSession = delta(f1, await memorySnapshot(), o.selectedSessions)
    const [rev1 = 0, rev2 = 0] = await client.connect(2, USER, PASS)
    await client.run(rev2, 'ENABLE IMAP4rev2')
    const mid = Math.ceil(o.messages / 2)
    const measure = async (name: string, conn: number, command: string, before?: string): Promise<CommandReport> => {
      const runs: CommandRun[] = []
      let head: readonly string[] = []
      for (let i = 0; i < o.repeat; i++) {
        if (before) await client.run(conn, before)
        timings.clear()
        const cpu = process.cpuUsage()
        const probe = loopProbe()
        const r = await client.run(conn, command)
        const loop = probe.stop()
        const used = process.cpuUsage(cpu)
        if (!/^T\d+ OK/.test(r.tagged)) throw new Error(`${command}: ${r.tagged}`)
        head = r.head
        const storeMs = Object.fromEntries([...timings].map(([k, v]) => [k, Math.round(v * 100) / 100]))
        runs.push({
          ms: r.ms,
          cpuMs: (used.user + used.system) / 1000,
          lines: r.lines,
          bytes: r.bytes,
          tagged: r.tagged,
          loop,
          storeMs,
        })
      }
      let profile: CommandReport['profile']
      if (profiler && o.profile) {
        if (before) await client.run(conn, before)
        await profiler.post('Profiler.start')
        await client.run(conn, command)
        const { profile: p } = await profiler.post('Profiler.stop')
        fs.writeFileSync(path.join(o.profile, `${o.store}-${name}.cpuprofile`), JSON.stringify(p))
        profile = summarizeProfile(p)
      }
      return {
        name,
        command,
        head,
        runs,
        medianMs: median(runs.map((r) => r.ms)),
        medianCpuMs: median(runs.map((r) => r.cpuMs)),
        maxBlockMs: Math.max(...runs.map((r) => Math.max(r.loop.eldMaxMs, r.loop.lagMaxMs))),
        ...(profile ? { profile } : {}),
      }
    }
    const commands = [
      await measure('select', rev1, 'SELECT INBOX', 'UNSELECT'),
      await measure('select-rev2', rev2, 'SELECT INBOX', 'UNSELECT'),
      await measure('examine', rev1, 'EXAMINE INBOX', 'UNSELECT'),
      await measure('status', rev1, 'STATUS INBOX (MESSAGES UNSEEN UIDNEXT)'),
    ]
    await client.run(rev1, 'SELECT INBOX')
    commands.push(
      await measure('fetch-flags', rev1, 'UID FETCH 1:* (FLAGS)'),
      await measure('search-subject', rev1, 'UID SEARCH SUBJECT quarterly'),
      await measure('search-from', rev1, 'UID SEARCH FROM Okafor'),
      await measure('search-message-id', rev1, `UID SEARCH HEADER Message-ID <${mid}.perf@example.test>`),
      await measure('search-unseen', rev1, 'UID SEARCH UNSEEN'),
      await measure('search-body-rare', rev1, `UID SEARCH BODY TK${mid}X`),
      await measure('search-text-rare', rev1, `UID SEARCH TEXT TK${mid}X`),
      await measure('search-body-common', rev1, 'UID SEARCH BODY quarterly'),
    )

    const m0 = await memorySnapshot()
    const idle = await client.connect(o.idleSessions, USER, PASS)
    const m1 = await memorySnapshot()
    const selected = idle.slice(0, o.selectedSessions)
    for (const c of selected) await client.run(c, 'EXAMINE INBOX')
    const m2 = await memorySnapshot()
    for (const c of selected) await client.run(c, 'UID FETCH 1:* (FLAGS)')
    const m3 = await memorySnapshot()
    const memory = {
      examineFirstPerSession,
      idlePerSession: delta(m0, m1, o.idleSessions),
      selectedPerSession: delta(m1, m2, o.selectedSessions),
      selectedAfterFetchPerSession: delta(m1, m3, o.selectedSessions),
    }

    const byName = new Map(commands.map((c) => [c.name, c]))
    const ms = (name: string) => byName.get(name)?.medianMs ?? Number.NaN
    const fetch = byName.get('fetch-flags') as CommandReport
    const fetchBlock = median(fetch.runs.map((r) => Math.max(r.loop.eldMaxMs, r.loop.lagMaxMs)))
    const timed = (name: string, limit: number): Budget => ({
      name,
      limit: `<= ${limit} ms`,
      measured: `${ms(name).toFixed(1)} ms`,
      pass: ms(name) <= limit,
    })
    const budgets: Budget[] = [
      timed('select', 50),
      timed('select-rev2', 50),
      {
        name: 'fetch-flags event-loop block',
        limit: '<= 5 ms',
        measured: `${fetchBlock.toFixed(1)} ms (median of runs; worst ${fetch.maxBlockMs.toFixed(1)} ms)`,
        pass: fetchBlock <= 5,
      },
      timed('search-subject', 200),
      timed('search-from', 200),
      timed('search-message-id', 200),
      timed('search-body-rare', 200),
      timed('search-text-rare', 200),
      {
        name: 'RSS per idle authenticated session',
        limit: '<= 20 KB',
        measured: `${(memory.idlePerSession.rssBytes / 1024).toFixed(1)} KB (heap ${(memory.idlePerSession.heapBytes / 1024).toFixed(1)} KB)`,
        pass: memory.idlePerSession.rssBytes <= 20 * 1024,
      },
    ]
    const cpus = os.cpus()
    return {
      machine: {
        cpu: cpus[0]?.model ?? 'unknown',
        cores: cpus.length,
        memoryGiB: Math.round(os.totalmem() / 2 ** 30),
        platform: `${os.platform()} ${os.release()}`,
        node: process.version,
        loadavg: os
          .loadavg()
          .map((l) => l.toFixed(1))
          .join(' '),
      },
      options: o,
      build: indexing ? { ...build, ...indexing } : build,
      commands,
      memory,
      budgets,
    }
  } finally {
    await client.close()
    await listener.drain(100)
    await st.close()
    await store.close()
    await driver.close()
    await search?.close()
    if (dir && !o.keep) fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function main(argv: readonly string[]): Promise<PerfReport> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      messages: { type: 'string', default: '100000' },
      store: { type: 'string', default: 'sqlite' },
      data: { type: 'string' },
      keep: { type: 'boolean', default: false },
      port: { type: 'string', default: '23400' },
      repeat: { type: 'string', default: '5' },
      'idle-sessions': { type: 'string', default: '200' },
      'selected-sessions': { type: 'string', default: '10' },
      profile: { type: 'string' },
      client: { type: 'string', default: 'fork' },
      search: { type: 'string', default: 'none' },
    },
  })
  if (values.store !== 'sqlite' && values.store !== 'memory') throw new Error('--store is sqlite or memory')
  if (values.client !== 'fork' && values.client !== 'inline') throw new Error('--client is fork or inline')
  if (values.search !== 'none' && values.search !== 'fts5' && values.search !== 'fts5-inline')
    throw new Error('--search is none, fts5 or fts5-inline')
  return runPerf({
    messages: Number(values.messages),
    store: values.store,
    data: values.data ?? null,
    keep: values.keep,
    port: Number(values.port),
    repeat: Number(values.repeat),
    idleSessions: Number(values['idle-sessions']),
    selectedSessions: Number(values['selected-sessions']),
    profile: values.profile ?? null,
    client: values.client,
    search: values.search,
  })
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`)
