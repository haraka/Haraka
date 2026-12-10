import {
  createKernel,
  createLogger,
  createNotes,
  type DecideSpec,
  definePluginFor,
  type HookTable,
  type Kernel,
  type PluginName,
  resolveScope,
  ServiceRegistry,
  type Session,
  type SessionContext,
  sessionContext,
  type Verdict,
} from '@haraka/core'
import { createResultStore } from '@haraka/testing'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { HookRunner } from '@haraka/legacy'
import type { MicroRow } from '../micro/harness.ts'

interface BenchHooks {
  helo: DecideSpec<SessionContext, [host: string], Verdict>
}

const definePlugin = definePluginFor<BenchHooks>()
const hooks: HookTable<BenchHooks> = { helo: { kind: 'decide', context: sessionContext } }
const log = createLogger({ sinks: [], level: 'warn' }, { scope: 'worker:0' })

export function kernelWith(handlers: readonly ((...a: never[]) => unknown)[]): {
  kernel: Kernel<BenchHooks>
  session: Session
} {
  const plugins = handlers.map((fn, position) => ({
    binding: {
      plugin: `p${position}` as PluginName,
      scope: { kind: 'server', name: '*' } as const,
      args: {},
      position,
      legacy: false,
    },
    definition: definePlugin({ name: `p${position}`, hooks: { helo: fn as never } }),
    config: { main: { port: 25 } },
  }))
  const kernel = createKernel<BenchHooks>({ hooks, plugins, services: new ServiceRegistry(), log, listeners: ['smtp'] })
  const session = {
    id: 'B1',
    remote: { ip: '192.0.2.1' },
    hello: null,
    tls: null,
    auth: null,
    relaying: false,
    traceId: 't',
    notes: createNotes('session'),
    results: createResultStore(log),
    scope: resolveScope({ listener: 'smtp' }),
  } as unknown as Session
  return { kernel, session }
}

const syncNoop = () => undefined
const asyncNoop = async () => undefined
const configRead = (ctx: { config: { main: { port: number } } }) => (ctx.config.main.port === 0 ? undefined : undefined)

interface LegacyTarget {
  constructor: { name: string }
  state: number
  transaction: null
  logdebug(): void
  loginfo(): void
  logerror(): void
  logcrit(): void
}

export function legacyWith(n: number): { runner: HookRunner; target: LegacyTarget; own: () => void } {
  const runner = new HookRunner()
  const plugins = Array.from({ length: n }, (_, i) => ({
    name: `l${i}`,
    timeout: 30,
    hook_helo(next: () => void) {
      next()
    },
  }))
  for (const p of plugins) runner.register('helo', p, 'hook_helo')
  const target: LegacyTarget = {
    constructor: { name: 'Connection' },
    state: 1,
    transaction: null,
    logdebug() {},
    loginfo() {},
    logerror() {},
    logcrit() {},
  }
  const next = () => undefined
  return {
    runner,
    target,
    own: () => {
      for (const p of plugins) p.hook_helo(next)
    },
  }
}

export interface BenchApi {
  group(name: string, fn: () => void): unknown
  bench(name: string, fn: () => unknown): unknown
  do_not_optimize(v: unknown): unknown
}

export const SIZES = [10, 50] as const

/** The 05 §8.3 kernel benchmarks: each case beside the same handlers called directly ("own work"). */
export async function registerKernelBenches(api: BenchApi): Promise<void> {
  const { bench, group, do_not_optimize } = api
  for (const n of SIZES) {
    const sync = kernelWith(Array(n).fill(syncNoop))
    const fns = Array(n).fill(syncNoop) as (() => undefined)[]
    group(`decide, ${n} sync hooks`, () => {
      bench(`own sync ${n}`, () => {
        for (const fn of fns) do_not_optimize(fn())
      })
      bench(`kernel sync ${n}`, () => do_not_optimize(sync.kernel.decide('helo', sync.session, 'h')))
    })
    const asyncKernel = kernelWith(Array(n).fill(asyncNoop))
    const afns = Array(n).fill(asyncNoop) as (() => Promise<undefined>)[]
    group(`decide, ${n} async hooks`, () => {
      bench(`own async ${n}`, async () => {
        for (const fn of afns) await fn()
      })
      bench(`kernel async ${n}`, async () =>
        do_not_optimize(await asyncKernel.kernel.decide('helo', asyncKernel.session, 'h')),
      )
    })
    const legacy = legacyWith(n)
    group(`legacy, ${n} sync hooks`, () => {
      bench(`own legacy ${n}`, () => legacy.own())
      bench(`runner legacy ${n}`, () => do_not_optimize(legacy.runner.run('helo', legacy.target, undefined)))
    })
  }
  const reads = kernelWith(Array(10).fill(configRead))
  group('config read in a hook (10 hooks)', () => {
    bench('kernel config 10', () => do_not_optimize(reads.kernel.decide('helo', reads.session, 'h')))
  })
  const loader = createConfigLoader({ kind: 'objects', objects: { smtp: { main: { port: '25' } } }, env: false }, log)
  const handle = await loader.load('smtp.ini', schema({ main: { port: 'int=25' } }))
  group('config snapshot read', () => {
    bench('config read', () => do_not_optimize(handle.current().value.main.port))
  })
}

export interface Budget {
  readonly item: string
  readonly measured_ns: number
  readonly budget_ns: number
  readonly ok: boolean
}

const p50 = (rows: readonly MicroRow[], name: string): number =>
  rows.find((r) => r.name.endsWith(name))?.p50_ns ?? Number.NaN

/** Per hook = (chain − own work) / N at the largest N; the fixed per-phase cost is reported separately. */
export function budgets(rows: readonly MicroRow[]): Budget[] {
  const n = SIZES[SIZES.length - 1] as number
  const perHook = (kind: string, own: string) => (p50(rows, `${kind} ${n}`) - p50(rows, `${own} ${n}`)) / n
  const slope = (kind: string) =>
    (p50(rows, `${kind} ${n}`) - p50(rows, `${kind} ${SIZES[0]}`)) / (n - (SIZES[0] as number))
  const items: [string, number, number][] = [
    ['kernel sync hook, over own work', perHook('kernel sync', 'own sync'), 20],
    ['kernel sync hook, marginal (slope 10→50)', slope('kernel sync'), 20],
    ['kernel async hook, over own work', perHook('kernel async', 'own async'), 100],
    ['legacy hook, over own work', perHook('runner legacy', 'own legacy'), 50],
    ['config read (snapshot property access)', p50(rows, 'config read'), 50],
    [
      'kernel phase with 10 sync hooks, over own work (whole call)',
      p50(rows, 'kernel sync 10') - p50(rows, 'own sync 10'),
      Number.POSITIVE_INFINITY,
    ],
  ]
  return items.map(([item, measured_ns, budget_ns]) => ({ item, measured_ns, budget_ns, ok: measured_ns <= budget_ns }))
}

export function formatBudgets(rows: readonly MicroRow[]): string {
  const out: string[] = []
  for (const b of budgets(rows)) {
    const budget = Number.isFinite(b.budget_ns) ? `<= ${b.budget_ns} ns` : 'reported'
    out.push(`${b.ok ? 'ok  ' : 'OVER'} ${b.measured_ns.toFixed(1).padStart(8)} ns  ${budget.padEnd(10)} ${b.item}`)
  }
  for (const r of rows) out.push(`  ${r.name.padEnd(24)} p50 ${r.p50_ns?.toFixed(1)} ns`)
  return `${out.join('\n')}\n`
}
