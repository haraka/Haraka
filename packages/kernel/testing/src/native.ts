import {
  type Address,
  type AnyPluginDefinition,
  type ChangeLog,
  type ChangeLogEntry,
  createKernel,
  createLogger,
  createNotes,
  type HookMapShape,
  type HookTable,
  jsonSink,
  type Kernel,
  type KernelOptions,
  type ListenerName,
  type Logger,
  type PluginBinding,
  type PluginName,
  type Recipient,
  type ResolvedScope,
  resolveScope,
  ServiceRegistry,
  type ServiceRef,
  type Session,
  type SessionId,
  type TraceId,
  type Transaction,
  type TransactionId,
} from 'haraka/core'
import { type HeaderChange, Headers } from 'haraka/smtp/headers'

import { createResultStore } from './results.ts'

export interface KitPlugin {
  readonly definition: AnyPluginDefinition
  readonly config?: unknown
  readonly binding?: Partial<PluginBinding>
  readonly rules?: Readonly<Record<string, string>>
}

export interface TestKernelOptions<H>
  extends Partial<Omit<KernelOptions<H>, 'hooks' | 'plugins' | 'services' | 'log'>> {
  readonly hooks: HookTable<H>
  readonly plugins: readonly (AnyPluginDefinition | KitPlugin)[]
  /** Injected services: the seam for DNS, clocks and stores (00 §3.2.13). */
  readonly services?: readonly { readonly ref: ServiceRef<unknown>; readonly impl: unknown }[]
  /** Also receives every log line as it is written, e.g. a tools/log-ids `writerSource`. */
  readonly onLine?: (line: string) => void
}

export interface TestKernel<H extends HookMapShape<H>> {
  readonly kernel: Kernel<H>
  readonly services: ServiceRegistry
  readonly log: Logger
  /** Every line written through the kernel's logger, as JSON (feed them to tools/log-ids). */
  readonly lines: string[]
  session(opts?: SessionOptions): Session
  transaction(session: Session, opts?: { readonly relaying?: boolean }): Transaction
  /** The session a transaction belongs to: hand it to `transactionContext`. */
  sessionOf(txn: Transaction): Session
}

export interface SessionOptions {
  readonly ip?: string
  readonly helo?: string
  readonly relaying?: boolean
  readonly scope?: ResolvedScope
}

/** The change log of a kit transaction: the entries the SMTP transaction records for the same edits. */
function changeLog(): ChangeLog & {
  record(op: ChangeLogEntry['op'], path: string, before: unknown, after: unknown): void
} {
  const entries: ChangeLogEntry[] = []
  return {
    entries,
    record(op, path, before, after) {
      entries.push({
        seq: entries.length + 1,
        plugin: 'core',
        hook: 'core',
        op,
        path,
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
        at: Date.now(),
      })
    },
    since: (seq) => entries.filter((e) => e.seq > seq),
  }
}

/**
 * A native-plugin test kit on the real kernel: real chains, policy, deadlines and on_error, with in-memory sessions.
 * Sessions and transactions here are plain objects of the core shapes; the protocol engines build the real ones.
 */
export function createTestKernel<H extends HookMapShape<H>>(options: TestKernelOptions<H>): TestKernel<H> {
  const lines: string[] = []
  const onLine = options.onLine
  const log = createLogger(
    {
      sinks: [
        jsonSink((l) => {
          lines.push(l)
          onLine?.(`${l}\n`)
        }),
      ],
      level: 'debug',
    },
    { scope: 'worker:0' },
  )
  const services = new ServiceRegistry()
  for (const { ref, impl } of options.services ?? []) services.provide(ref, impl)
  const sessions = new Map<string, Session>()
  let n = 0
  const plugins = options.plugins.map((item, position) => {
    const p: KitPlugin = 'kind' in item ? { definition: item } : item
    return {
      binding: {
        plugin: p.definition.name as PluginName,
        scope: { kind: 'server', name: '*' },
        args: {},
        position,
        legacy: false,
        ...p.binding,
      } as PluginBinding,
      definition: p.definition,
      config: p.config ?? {},
      ...(p.rules === undefined ? {} : { rules: p.rules }),
    }
  })
  const { hooks, services: _s, plugins: _p, onLine: _l, ...rest } = options
  const kernel = createKernel<H>({ ...rest, hooks, plugins, services, log })
  return {
    kernel,
    services,
    log,
    lines,
    session(opts = {}) {
      const id = `T${++n}` as SessionId
      const session: Session & { relaying: boolean; transaction: Transaction | null; transactionCount: number } = {
        id,
        protocol: 'smtp',
        listener: { name: 'smtp' as ListenerName, protocol: 'smtp', host: '127.0.0.1', port: 25, implicitTls: false },
        remote: { ip: opts.ip ?? '192.0.2.1', port: 1025, host: null, isPrivate: false, isLocal: false },
        local: { ip: '127.0.0.1', port: 25, host: 'mx.test' },
        proxy: null,
        tls: null,
        hello: opts.helo === undefined ? null : { verb: 'EHLO', host: opts.helo },
        auth: null,
        relaying: opts.relaying ?? false,
        setRelaying(value: boolean) {
          session.relaying = value
        },
        tenant: null,
        traceId: `${id}-trace` as TraceId,
        notes: createNotes('session'),
        results: createResultStore(log.child({ conn_id: id })),
        transaction: null,
        transactionCount: 0,
        capabilities: [],
        errors: 0,
        decisions: [],
        startedAt: Date.now(),
        scope: opts.scope ?? resolveScope({ listener: 'smtp' }),
      }
      sessions.set(id, session)
      return session
    },
    transaction(session, opts = {}) {
      const count = session.transactionCount + 1
      const id = `${session.id}.${count}` as TransactionId
      const changes = changeLog()
      const rcpts: Recipient[] = []
      const txn: Transaction & { mailFrom: Address | null; mailParams: Transaction['mailParams'] } = {
        id,
        session: session.id,
        mailFrom: null,
        mailParams: {},
        rcpts,
        envelope: {
          setMailFrom(address, params) {
            changes.record('replace', '/envelope/from', txn.mailFrom?.address, address.address)
            txn.mailFrom = address
            if (params) txn.mailParams = params
          },
          addRecipient(address, params = {}) {
            rcpts.push({ address, params, status: 'accepted', scopeDomain: null })
            changes.record('add', `/envelope/to/${rcpts.length - 1}`, undefined, address.address)
          },
          replaceRecipient(index, address) {
            const old = rcpts[index]
            if (old === undefined) throw new RangeError(`no recipient ${index}`)
            rcpts[index] = { ...old, address, original: old.address }
            changes.record('replace', `/envelope/to/${index}`, old.address.address, address.address)
          },
          removeRecipient(index) {
            const [old] = rcpts.splice(index, 1)
            if (old === undefined) throw new RangeError(`no recipient ${index}`)
            changes.record('remove', `/envelope/to/${index}`, old.address.address, undefined)
          },
        },
        headers: new Headers([], (c: HeaderChange) =>
          c.op === 'add'
            ? changes.record('add', `/message/headers/${c.index}`, undefined, [c.field.name, c.field.raw])
            : changes.record('remove', `/message/headers/${c.index}`, [c.field.name, c.field.raw], undefined),
        ),
        body: null,
        notes: createNotes('transaction'),
        results: createResultStore(log.child({ conn_id: session.id, txn_id: id })),
        changes,
        decisions: [],
        relaying: opts.relaying ?? session.relaying,
        tenant: session.tenant,
        traceId: session.traceId,
        scope: session.scope,
        startedAt: Date.now(),
      }
      Object.assign(session, { transaction: txn, transactionCount: count })
      return txn
    },
    sessionOf: (txn) => sessions.get(txn.session) as Session,
  }
}
