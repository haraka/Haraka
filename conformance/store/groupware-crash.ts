import { fork } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AccountId } from 'haraka/core'
import { type Collection, etagOf, GroupwareError, type GroupwareStore } from 'haraka-suite/groupware'
import {
  createGroupwareService,
  createInProcessNotifier,
  type GroupwareDriver,
  type MailStoreDriver,
  type StoreService,
} from 'haraka-suite/store'
import { createStoreClient, SQLITE_CAPABILITIES } from '#suite/store-sqlite/index'
import { runCrashLoop } from '../crash/loop.ts'
import { killHard, spawnServer, withoutCoverage } from '../lib/spawn.ts'
import type { HostModule } from './crash-kit.ts'
import { ipcCaller } from './crash-kit.ts'
import { event } from './groupware-fixture.ts'
import { ALICE, collect, service } from './kit.ts'

/** What the groupware workload asks of the process under test; every reply is sent only after the call resolved. */
export interface GroupwareCrashOps {
  put(name: string, version: number): Promise<{ token: string }>
  /** Null when the object was not there. */
  remove(name: string): Promise<{ token: string } | null>
}

export interface GroupwareCrashTarget {
  start(): Promise<{ child: import('node:child_process').ChildProcess; ops: GroupwareCrashOps; stop(): Promise<void> }>
  /** After the kill: the same data opened in this process. */
  inspect(): Promise<{
    groupware: GroupwareDriver
    ensureAccount(account: AccountId): Promise<void>
    close(): Promise<void>
  }>
}

const bytesOf = (name: string, version: number) => event({ uid: name, summary: `${name} v${version}` })

const gwOf = (driver: MailStoreDriver) => (driver as MailStoreDriver & { groupware: GroupwareDriver }).groupware

/** The ops over one account's default calendar. */
export function groupwareOps(store: GroupwareStore, calendar: Collection): GroupwareCrashOps {
  const origin = { via: 'admin', session: null, principal: null } as const
  return {
    async put(name, version) {
      const e = bytesOf(name, version)
      const r = await store.put(calendar.id, `${name}.ics`, e.bytes, e.parsed, {
        precondition: { type: 'none' },
        contentType: 'text/calendar',
        origin,
      })
      return { token: `${r.token}` }
    },
    async remove(name) {
      try {
        return { token: `${await store.delete(calendar.id, `${name}.ics`, { type: 'none' }, origin)}` }
      } catch (err) {
        if (err instanceof GroupwareError && err.code === 'GW_NO_OBJECT') return null
        throw err
      }
    },
  }
}

async function openOps(groupware: GroupwareDriver, ensureAccount: (a: AccountId) => Promise<void>) {
  const gw = createGroupwareService({ driver: groupware, notifier: createInProcessNotifier(), ensureAccount })
  const store = await gw.open(ALICE)
  return groupwareOps(store, (await store.collectionByName('calendar', 'default')) as Collection)
}

/** host.ts in groupware mode. */
export function groupwareHostOps(driver: MailStoreDriver, svc: StoreService): Promise<GroupwareCrashOps> {
  return openOps(gwOf(driver), (a) => svc.ensureAccount(a))
}

const HOST = path.join(import.meta.dirname, 'host.ts')

/** Any driver with `.groupware`: a host child process serves the ops; the host is what gets killed. */
export function groupwareHostTarget(module: string, dataRef: string): GroupwareCrashTarget {
  return {
    async start() {
      const s = await spawnServer<Record<string, never>>({
        command: process.execPath,
        args: [HOST, module, dataRef, 'groupware'],
      })
      const call = ipcCaller(s.child)
      return {
        child: s.child,
        ops: { put: (...a) => call('put', a), remove: (...a) => call('remove', a) },
        stop: async () => {},
      }
    },
    async inspect() {
      const parts = await ((await import(pathToFileURL(module).href)) as HostModule).openParts(dataRef)
      const svc = service(parts)
      return { groupware: gwOf(parts.driver), ensureAccount: (a) => svc.ensureAccount(a), close: parts.close }
    },
  }
}

const PROCESS = path.join(
  import.meta.dirname,
  '..',
  '..',
  'packages',
  'kernel',
  'suite',
  'src',
  'store-sqlite',
  'process.ts',
)

/** The store process is what gets killed; this process holds the RPC client. */
export function groupwareProcessTarget(root: string, inspect: GroupwareCrashTarget['inspect']): GroupwareCrashTarget {
  const meta = path.join(root, 'meta')
  const socket = path.join(root, 'store.sock')
  return {
    async start() {
      const child = fork(PROCESS, ['--dir', meta, '--socket', socket], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        env: withoutCoverage(process.env),
      })
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve())
        child.once('exit', (code) => reject(new Error(`store process exited ${code}`)))
      })
      const client = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES, connectTimeoutMs: 100 })
      const ensure = (a: AccountId) =>
        client.createAccount(a, { mailboxes: [{ name: 'INBOX', specialUse: [] }] }).catch(() => undefined)
      return { child, ops: await openOps(client.groupware, ensure), stop: () => client.close() }
    },
    inspect,
  }
}

const NAMES = Array.from({ length: 24 }, (_, i) => `ev${i}`)

/** What the clients were promised per object name. */
class GroupwareLedger {
  /** The acknowledged state: the version present, or null for absent. */
  readonly acked = new Map<string, number | null>()
  /** States an unacknowledged call may have left. */
  readonly maybe = new Map<string, (number | null)[]>()
  readonly busy = new Set<string>()
  readonly tokens = new Set<string>()
  readonly errors: string[] = []
  maxToken = 0n
  counts = { put: 0, remove: 0 }
  #version = 0

  version(): number {
    return ++this.#version
  }

  token(t: string): void {
    if (this.tokens.has(t)) this.errors.push(`token ${t} handed out twice`)
    this.tokens.add(t)
    if (BigInt(t) > this.maxToken) this.maxToken = BigInt(t)
  }

  reconcile(found: Map<string, number>, token: bigint, problems: readonly string[]): string[] {
    const failures = [...this.errors.splice(0), ...problems.map((p) => `verify: ${p}`)]
    for (const name of NAMES) {
      const now = found.get(name) ?? null
      const allowed = [this.acked.get(name) ?? null, ...(this.maybe.get(name) ?? [])]
      if (!allowed.includes(now))
        failures.push(`${name}: found ${now === null ? 'nothing' : `v${now}`}, allowed ${JSON.stringify(allowed)}`)
      this.acked.set(name, now)
    }
    if (token < this.maxToken) failures.push(`account token ${token} below ${this.maxToken} handed out`)
    this.maybe.clear()
    this.busy.clear()
    return failures
  }
}

async function writeOne(ops: GroupwareCrashOps, ledger: GroupwareLedger, put: boolean): Promise<void> {
  const free = NAMES.filter((n) => !ledger.busy.has(n))
  const name = free[Math.floor(Math.random() * free.length)] as string
  ledger.busy.add(name)
  if (put) {
    const v = ledger.version()
    ledger.maybe.set(name, [...(ledger.maybe.get(name) ?? []), v])
    const r = await ops.put(name, v)
    ledger.token(r.token)
    ledger.acked.set(name, v)
    ledger.counts.put++
  } else {
    ledger.maybe.set(name, [...(ledger.maybe.get(name) ?? []), null])
    const r = await ops.remove(name)
    if (r) ledger.token(r.token)
    ledger.acked.set(name, null)
    ledger.counts.remove++
  }
  ledger.maybe.delete(name)
  ledger.busy.delete(name)
}

async function workload(ops: GroupwareCrashOps, ledger: GroupwareLedger, alive: () => boolean): Promise<void> {
  const writer = async () => {
    while (alive()) await writeOne(ops, ledger, Math.random() < 0.75)
  }
  await Promise.all([writer(), writer(), writer(), writer()])
}

async function check(target: GroupwareCrashTarget, ledger: GroupwareLedger, i: number): Promise<string[]> {
  const parts = await target.inspect()
  try {
    const gw = createGroupwareService({
      driver: parts.groupware,
      notifier: createInProcessNotifier(),
      ensureAccount: parts.ensureAccount,
    })
    const store = await gw.open(ALICE)
    const calendar = (await store.collectionByName('calendar', 'default')) as Collection
    const found = new Map<string, number>()
    const failures: string[] = []
    for (const o of await collect(store.get(calendar.id, null, { data: true }))) {
      const name = o.name.replace(/\.ics$/, '')
      const version = Number(/ v(\d+)\r\n/.exec(new TextDecoder().decode(o.data))?.[1])
      if (o.etag !== etagOf(bytesOf(name, version).bytes)) failures.push(`${o.name}: bytes changed`)
      found.set(name, version)
    }
    const report = await gw.verify(ALICE)
    failures.push(
      ...ledger.reconcile(
        found,
        await store.token(),
        report.problems.map((p) => p.problem),
      ),
    )
    return failures.map((f) => `iteration ${i}: ${f}`)
  } finally {
    await parts.close()
  }
}

export interface GroupwareCrashResult {
  readonly iterations: number
  readonly meanKillMs: number
  readonly failures: readonly string[]
  readonly counts: GroupwareLedger['counts']
}

/**
 * 08 §8 for groupware: kill -9 at a random moment under concurrent PUT and DELETE (after one acknowledged PUT), then check that every
 * acknowledged write is there (or was overtaken only by an unacknowledged one), no token was handed out twice, the
 * account token covers every token seen, the bytes are intact, and verify passes.
 */
export async function groupwareCrashTest(
  target: GroupwareCrashTarget,
  opts: { iterations: number; killAfterMs?: [number, number] },
): Promise<GroupwareCrashResult> {
  const ledger = new GroupwareLedger()
  let stop: (() => Promise<void>) | null = null
  const result = await runCrashLoop({
    iterations: opts.iterations,
    killAfterMs: opts.killAfterMs ?? [20, 200],
    async start() {
      const s = await target.start()
      stop = s.stop
      // The kill timer starts after one acknowledged PUT: on a loaded machine a timed kill can land before any.
      await writeOne(s.ops, ledger, true).catch(async (err) => {
        await killHard(s.child)
        throw err
      })
      return { child: s.child, endpoints: s.ops }
    },
    workload: (ops, alive) => workload(ops, ledger, alive),
    async check(i) {
      await stop?.()
      return check(target, ledger, i)
    },
  })
  return { ...result, counts: ledger.counts }
}
