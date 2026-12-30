import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { describe, it } from 'node:test'

import {
  accept,
  type AnyPluginDefinition,
  cont,
  createKernel,
  createServiceRef,
  defineCheckFor,
  definePluginFor,
  definePolicyFor,
  discard,
  disconnect,
  dnsServiceRef,
  type HookTable,
  type KernelOptions,
  type KernelPlugin,
  logScope,
  type MaybePromise,
  metricsServiceRef,
  type PluginBinding,
  PluginError,
  type PluginName,
  reject,
  resolveScope,
  type ScopeRef,
  scopeProblem,
  type Session,
  ServiceRegistry,
  serverContext,
  sessionContext,
  tempfail,
  transactionContext,
} from '#core'
import { makeSession, makeTxn, recordLogger, server, type TestHooks } from './support.ts'

const definePlugin = definePluginFor<TestHooks>()
const defineCheck = defineCheckFor<TestHooks, { 'remote.ip': string; 'envelope.mailFrom': unknown; helo: string }>()
const definePolicy = definePolicyFor<TestHooks>()

const sessions = new Map<string, Session>()

const hooks: HookTable<TestHooks> = {
  init_master: { kind: 'lifecycle', context: serverContext },
  connect: {
    kind: 'decide',
    context: sessionContext,
    decisions: ['accept', 'reject', 'tempfail', 'disconnect'],
    crashCloses: true,
  },
  helo: { kind: 'decide', context: sessionContext, decisions: ['accept', 'reject', 'tempfail', 'disconnect'] },
  mail: { kind: 'decide', context: transactionContext((t) => sessions.get(t.session) as Session) },
  rcpt: { kind: 'decide', context: transactionContext((t) => sessions.get(t.session) as Session), deadlineMs: 300 },
  lookup: { kind: 'provide', context: sessionContext, decisions: ['reject', 'tempfail'] },
  capabilities: { kind: 'transform', context: sessionContext, decisions: ['reject'] },
  rset: { kind: 'lifecycle', context: sessionContext },
  disconnect: { kind: 'observe', context: sessionContext },
  deny: { kind: 'decide', context: sessionContext, decisions: ['accept'] },
}

const SERVER: ScopeRef = { kind: 'server', name: '*' }

interface Bound {
  readonly def: AnyPluginDefinition
  readonly binding?: Partial<PluginBinding>
  readonly config?: unknown
  readonly rules?: Record<string, string>
}

function setup(list: (AnyPluginDefinition | Bound)[], options: Partial<KernelOptions<TestHooks>> = {}) {
  const { log, records } = recordLogger()
  const services = new ServiceRegistry()
  const plugins: KernelPlugin[] = list.map((item, position) => {
    const b: Bound = 'kind' in item ? { def: item } : item
    return {
      binding: {
        plugin: b.def.name as PluginName,
        scope: SERVER,
        args: {},
        position,
        legacy: false,
        ...b.binding,
      },
      definition: b.def,
      config: b.config ?? {},
      ...(b.rules === undefined ? {} : { rules: b.rules }),
    }
  })
  const kernel = createKernel<TestHooks>({ hooks, plugins, services, log, listeners: ['smtp'], ...options })
  const session = makeSession(log)
  sessions.set(session.id, session)
  const txn = makeTxn(session, log)
  return { kernel, records, services, session, txn, log }
}

/** The outcome of a call that must have stayed on the sync path. */
function S<T>(value: MaybePromise<T>): T {
  assert.ok(!(value instanceof Promise), 'expected a synchronous outcome')
  return value as T
}

const tick = () => new Promise((r) => setImmediate(r))

describe('decide', () => {
  it('returns synchronously when every handler is sync; first decision wins', () => {
    const calls: string[] = []
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { helo: (_ctx, host) => void calls.push(`a:${host}`) } }),
      definePlugin({ name: 'b', hooks: { helo: () => cont() as never } }),
      definePlugin({ name: 'c', hooks: { helo: () => reject(550, '5.7.1', 'no') } }),
      definePlugin({ name: 'd', hooks: { helo: () => void calls.push('d') } }),
    ])
    const out = kernel.decide('helo', session, 'x.test')
    assert.ok(!(out instanceof Promise))
    assert.deepEqual(calls, ['a:x.test'])
    assert.equal(out.decision?.action, 'reject')
    assert.equal(out.decidedBy?.plugin, 'c')
    assert.equal(out.decidedBy?.reason, 'returned')
    assert.equal(out.decidedBy?.kind, 'decide')
    assert.deepEqual(out.decidedBy?.scope, SERVER)
  })

  it('returns an empty outcome for an empty chain', () => {
    const { kernel, session } = setup([])
    assert.deepEqual(S(kernel.decide('helo', session, 'x')).decision, undefined)
  })

  it('continues asynchronously after a promise and keeps order', async () => {
    const calls: string[] = []
    const { kernel, session } = setup([
      definePlugin({
        name: 'a',
        hooks: {
          helo: async () => {
            calls.push('a')
          },
        },
      }),
      definePlugin({ name: 'b', hooks: { helo: () => void calls.push('b') } }),
      definePlugin({ name: 'c', hooks: { helo: async () => accept() } }),
    ])
    const out = kernel.decide('helo', session, 'h')
    assert.ok(out instanceof Promise)
    assert.equal((await out).decision?.action, 'accept')
    assert.deepEqual(calls, ['a', 'b'])
  })

  it('passes up to three and more args to handlers', () => {
    const seen: unknown[] = []
    const { kernel, session, txn } = setup([
      definePlugin({ name: 'a', hooks: { rcpt: (_ctx, ...args) => void seen.push(args) } }),
      definePlugin({ name: 'b', hooks: { mail: (_ctx, from) => void seen.push(from) } }),
    ])
    kernel.decide('rcpt', txn, '1', '2', '3')
    kernel.decide('mail', txn, 'f')
    kernel.decide('connect', session)
    assert.deepEqual(seen, [['1', '2', '3'], 'f'])
  })

  it('builds a context with session, txn, config, results, log and services', () => {
    let seen: Record<string, unknown> = {}
    const ref = createServiceRef<string>('test.thing')
    const { kernel, txn, session, services, records } = setup([
      {
        def: definePlugin({
          name: 'ctx',
          hooks: {
            mail(ctx) {
              ctx.results.add({ pass: 'x' })
              ctx.log.info('hello')
              seen = {
                session: ctx.session,
                txn: ctx.txn,
                remote: ctx.remote,
                headers: ctx.headers,
                config: ctx.config,
                plugin: ctx.plugin.name,
                service: ctx.services.get(ref),
                server: (ctx as unknown as { server: unknown }).server,
                delivery: (ctx as unknown as { delivery: unknown }).delivery,
                event: (ctx as unknown as { event: unknown }).event,
                results: [ctx.results, ctx.results],
                log: [ctx.log, ctx.log],
              }
            },
          },
        }),
        config: { main: { on: true } },
      },
    ])
    services.provide(ref, 'thing')
    kernel.decide('mail', txn, 'f')
    assert.equal(seen.session, session)
    assert.equal(seen.txn, txn)
    assert.equal(seen.remote, session.remote)
    assert.equal(seen.headers, txn.headers)
    assert.deepEqual(seen.config, { main: { on: true } })
    assert.equal(seen.plugin, 'ctx')
    assert.equal(seen.service, 'thing')
    assert.equal(seen.server, null)
    assert.equal(seen.delivery, undefined)
    assert.equal(seen.event, undefined)
    const [r1, r2] = seen.results as unknown[]
    const [l1, l2] = seen.log as unknown[]
    assert.equal(r1, r2)
    assert.equal(l1, l2)
    assert.ok(txn.results.has('ctx', 'pass', 'x'))
    const line = records.find((r) => r.msg === 'hello')
    assert.equal(line?.txn_id, txn.id)
    assert.equal(line?.conn_id, session.id)
    assert.equal(line?.origin, 'ctx')
  })

  it('times a rejected server hook with no session ids', async () => {
    const seen: unknown[] = []
    const onHook = (m: unknown) => void seen.push(m)
    diagnostics_channel.subscribe('haraka:hook', onHook)
    try {
      const { kernel } = setup([
        definePlugin({
          name: 's',
          on_error: 'continue',
          hooks: { init_master: async () => Promise.reject(new Error('x')) },
        }),
      ])
      assert.equal((await kernel.lifecycle('init_master', server)).failure, null)
    } finally {
      diagnostics_channel.unsubscribe('haraka:hook', onHook)
    }
    assert.deepEqual(
      seen.map((m) => {
        const { plugin, async, session, txn } = m as Record<string, unknown>
        return { plugin, async, session, txn }
      }),
      [{ plugin: 's', async: true, session: null, txn: null }],
    )
  })

  it('gives server hooks a server context', () => {
    let seen: unknown
    const { kernel } = setup([
      definePlugin({
        name: 's',
        hooks: {
          init_master(ctx) {
            seen = [
              ctx.server,
              (ctx as unknown as { session: unknown }).session,
              (ctx as unknown as { results: unknown }).results,
            ]
            ctx.log.info('boot line')
          },
        },
      }),
    ])
    const out = S(kernel.lifecycle('init_master', server))
    assert.deepEqual(out, { failure: null, decision: undefined, decidedBy: null })
    assert.deepEqual(seen, [server, null, undefined])
  })

  it('applies a DNS default signal', async () => {
    const signals: unknown[] = []
    const { kernel, session, services } = setup([
      definePlugin({
        name: 'dns',
        hooks: {
          async helo(ctx) {
            await ctx.dns.resolve('a.test', 'A')
            await ctx.dns.resolve('a.test', 'A', undefined)
            const own = new AbortController().signal
            await ctx.dns.resolve('a.test', 'A', own)
            assert.equal(signals[2], own)
            const [d1, d2] = [ctx.dns, ctx.dns]
            assert.equal(d1, d2)
          },
        },
      }),
    ])
    services.provide(dnsServiceRef, {
      resolve: async (_n, _t, signal) => {
        signals.push(signal)
        return { records: [], authenticated: false, ttl: 0, nxdomain: true }
      },
    })
    await kernel.decide('helo', session, 'h')
    assert.ok(signals[0] instanceof AbortSignal)
  })

  it('treats an invalid return as a crash', () => {
    const { kernel, session, records } = setup([
      definePlugin({ name: 'bad', hooks: { helo: () => ({ nope: 1 }) as never } }),
    ])
    const out = S(kernel.decide('helo', session, 'h'))
    assert.equal(out.decision?.action, 'tempfail')
    assert.equal(out.decidedBy?.reason, 'error')
    assert.match(records.find((r) => r.level === 'crit')?.msg ?? '', /bad invalid-return in hook helo/)
  })

  it('treats an invalid return that JSON cannot hold as a crash, sync or async', async () => {
    const circular: Record<string, unknown> = { big: 1n }
    circular.self = circular
    for (const helo of [() => circular as never, async () => circular as never]) {
      const { kernel, session, records } = setup([definePlugin({ name: 'bad', hooks: { helo } })])
      const out = await kernel.decide('helo', session, 'h')
      assert.equal(out.decision?.action, 'tempfail')
      assert.equal(out.decidedBy?.reason, 'error')
      assert.match(records.find((r) => r.level === 'crit')?.err?.message ?? '', /returned .*big: 1n/)
    }
  })

  it("a thrown PluginError keeps its failure kind, as a wrapped v3 plugin's timeout", async () => {
    for (const helo of [
      () => {
        throw new PluginError('v3', 'helo', 'timeout')
      },
      async () => Promise.reject(new PluginError('v3', 'helo', 'timeout')),
    ]) {
      const { kernel, session, records } = setup([definePlugin({ name: 'v3', hooks: { helo } })])
      const out = await kernel.decide('helo', session, 'h')
      assert.equal(out.decidedBy?.reason, 'timeout')
      assert.match(records.find((r) => r.level === 'crit')?.msg ?? '', /plugin v3 timeout in hook helo/)
    }
  })

  it('rejects decisions the hook does not allow and codes of the wrong class', () => {
    for (const d of [discard(), reject(450, '4.7.1', 'x'), tempfail(550, '5.7.1', 'x')]) {
      const { kernel, session } = setup([definePlugin({ name: 'bad', hooks: { helo: () => d as never } })])
      assert.equal(S(kernel.decide('helo', session, 'h')).decidedBy?.reason, 'error')
    }
    const { kernel, txn } = setup([definePlugin({ name: 'ok', hooks: { mail: () => discard('x') } })])
    assert.equal(S(kernel.decide('mail', txn, 'f')).decision?.action, 'discard')
  })
})

describe('on_error', () => {
  it('a sync throw is a 4xx under tempfail; 421 + close on a crashCloses hook', () => {
    const { kernel, session } = setup([
      definePlugin({
        name: 'boom',
        hooks: {
          helo: () => {
            throw new Error('x')
          },
          connect: () => {
            throw new Error('y')
          },
        },
      }),
    ])
    const helo = S(kernel.decide('helo', session, 'h'))
    assert.deepEqual([helo.decision?.action, (helo.decision as { code: number }).code], ['tempfail', 451])
    const conn = S(kernel.decide('connect', session))
    assert.deepEqual(
      conn.decision,
      tempfail(421, '4.3.0', 'Temporary failure, closing connection', { disconnect: true }),
    )
    assert.equal(conn.decidedBy?.plugin, 'boom')
  })

  it('continue skips the failed plugin, from the binding or the definition', async () => {
    const { kernel, session, records } = setup([
      {
        def: definePlugin({
          name: 'a',
          hooks: {
            helo: () => {
              throw new Error('x')
            },
          },
        }),
        binding: { on_error: 'continue' },
      },
      definePlugin({ name: 'b', on_error: 'continue', hooks: { helo: async () => Promise.reject('str') } }),
      definePlugin({ name: 'c', hooks: { helo: () => accept() } }),
    ])
    const out = await kernel.decide('helo', session, 'h')
    assert.equal(out.decidedBy?.plugin, 'c')
    const crits = records.filter((r) => r.level === 'crit')
    assert.match(crits[0]?.msg ?? '', /a throw in hook helo \(on_error=continue\)/)
    assert.equal(crits[0]?.err?.message, 'x')
    assert.match(crits[1]?.msg ?? '', /b reject/)
  })

  it('a rejection is a 4xx and is counted and published', async () => {
    const counted: unknown[] = []
    const published: unknown[] = []
    const { kernel, session, services } = setup([
      definePlugin({ name: 'r', hooks: { helo: async () => Promise.reject(new Error('down')) } }),
    ])
    services.provide(metricsServiceRef, {
      counter: () => ({ inc: (labels) => void counted.push(labels) }),
      gauge: () => assert.fail(),
      histogram: () => assert.fail(),
    })
    const listener = (m: unknown) => void published.push(m)
    diagnostics_channel.subscribe('haraka:plugin:error', listener)
    const out = await kernel.decide('helo', session, 'h')
    diagnostics_channel.unsubscribe('haraka:plugin:error', listener)
    assert.equal(out.decision?.action, 'tempfail')
    assert.deepEqual(counted, [{ plugin: 'r', hook: 'helo', failure: 'reject' }])
    assert.equal((published[0] as { plugin: string }).plugin, 'r')
  })

  it('a published crash carries the session and transaction ids, null outside them', async () => {
    const published: { hook: string; session: unknown; txn: unknown }[] = []
    const crash = () => Promise.reject(new Error('down'))
    const { kernel, session, txn } = setup([
      definePlugin({ name: 'r', hooks: { init_master: crash, helo: crash, rcpt: crash } }),
    ])
    const listener = (m: unknown) => void published.push(m as (typeof published)[number])
    diagnostics_channel.subscribe('haraka:plugin:error', listener)
    try {
      await kernel.lifecycle('init_master', server)
      await kernel.decide('helo', session, 'h')
      await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    } finally {
      diagnostics_channel.unsubscribe('haraka:plugin:error', listener)
    }
    assert.deepEqual(
      published.map((p) => [p.hook, p.session, p.txn]),
      [
        ['init_master', null, null],
        ['helo', session.id, null],
        ['rcpt', session.id, txn.id],
      ],
    )
  })

  it('the phase deadline aborts the signal and tempfails', async () => {
    let reason: unknown
    const { kernel, txn } = setup([
      definePlugin({
        name: 'slow',
        hooks: {
          rcpt: (ctx) =>
            new Promise((resolve) => {
              ctx.signal.addEventListener('abort', () => {
                reason = ctx.signal.reason
                setTimeout(resolve, 5)
              })
            }),
        },
      }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    assert.equal(out.decidedBy?.reason, 'timeout')
    assert.equal((reason as { code: string }).code, 'ABORT_TIMEOUT')
    await new Promise((r) => setTimeout(r, 10))
  })

  it('a deadline on an on_error=continue plugin ends the phase without a decision', async () => {
    const { kernel, txn } = setup([
      definePlugin({ name: 'slow', on_error: 'continue', hooks: { rcpt: () => new Promise(() => {}) } }),
      definePlugin({ name: 'never', hooks: { rcpt: () => accept() } }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    assert.equal(out.decision, undefined)
  })

  it('a per-plugin timeout_ms inside the deadline fails only that plugin', async () => {
    const { kernel, txn } = setup([
      {
        def: definePlugin({ name: 'slow', hooks: { rcpt: () => new Promise(() => {}) } }),
        binding: { timeout_ms: 5, on_error: 'continue' },
      },
      definePlugin({
        name: 'slow2',
        timeout_ms: 5,
        on_error: 'continue',
        hooks: { rcpt: () => new Promise(() => {}) },
      }),
      definePlugin({ name: 'next', hooks: { rcpt: async () => accept() } }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    assert.equal(out.decidedBy?.plugin, 'next')
  })

  it("a plugin's own timeout_ms is its deadline, also past the phase deadline", async () => {
    const { kernel, txn } = setup(
      [
        definePlugin({
          name: 'patient',
          timeout_ms: 500,
          hooks: { mail: () => new Promise<undefined>((r) => setTimeout(() => r(undefined), 30)) },
        }),
        definePlugin({ name: 'next', hooks: { mail: async () => accept() } }),
      ],
      { deadlineMs: 5 },
    )
    assert.equal((await kernel.decide('mail', txn, 'f')).decidedBy?.plugin, 'next')
  })

  it('a timeout_ms past the longest timer Node can arm waits, not 1 ms', async () => {
    const { kernel, txn } = setup([
      definePlugin({
        name: 'patient',
        timeout_ms: 3_000_000_000,
        hooks: { mail: () => new Promise<undefined>((r) => setTimeout(() => r(undefined), 20)) },
      }),
      definePlugin({ name: 'next', hooks: { mail: async () => accept() } }),
    ])
    const out = await kernel.decide('mail', txn, 'f')
    assert.equal(out.decidedBy?.plugin, 'next')
  })

  it('a per-plugin timeout under tempfail ends the phase', async () => {
    const { kernel, txn } = setup([
      definePlugin({ name: 'slow', timeout_ms: 5, hooks: { rcpt: () => new Promise(() => {}) } }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    assert.deepEqual([out.decision?.action, out.decidedBy?.reason], ['tempfail', 'timeout'])
  })

  it('ignores a late rejection after a timeout', async () => {
    const { kernel, txn } = setup([
      definePlugin({
        name: 'late',
        timeout_ms: 2,
        on_error: 'continue',
        hooks: { rcpt: () => new Promise((_r, rej) => setTimeout(() => rej(new Error('late')), 10)) },
      }),
      definePlugin({ name: 'next', hooks: { rcpt: () => accept() } }),
    ])
    assert.equal((await kernel.decide('rcpt', txn, 'a', 'b', 'c')).decidedBy?.plugin, 'next')
    await new Promise((r) => setTimeout(r, 15))
  })

  it('ignores a late settle after a timeout', async () => {
    let late: (() => void) | undefined
    const { kernel, txn } = setup([
      definePlugin({
        name: 'late',
        timeout_ms: 5,
        hooks: { rcpt: () => new Promise<undefined>((r) => (late = () => r(undefined))) },
      }),
      definePlugin({ name: 'late2', timeout_ms: 5, hooks: { rcpt: () => Promise.reject(new Error('late')) } }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    late?.()
    await tick()
    assert.equal(out.decidedBy?.plugin, 'late')
  })
})

describe('abort and drain', () => {
  it('abort() resolves a running phase without a decision', async () => {
    let signal: AbortSignal | undefined
    const { kernel, session } = setup([
      definePlugin({
        name: 'wait',
        hooks: {
          helo: (ctx) => {
            signal = ctx.signal
            return new Promise(() => {})
          },
        },
      }),
    ])
    const p = kernel.decide('helo', session, 'h')
    kernel.abort({})
    kernel.abort(session)
    const out = await p
    assert.equal(out.decision, undefined)
    assert.equal((signal as AbortSignal).reason.code, 'ABORT_DISCONNECT')
  })

  it('the drain signal aborts handler signals; the plugin decides what to do', async () => {
    const drain = new AbortController()
    const { kernel, session } = setup(
      [
        definePlugin({
          name: 'w',
          hooks: {
            helo: (ctx) =>
              new Promise((_resolve, rejectIt) =>
                ctx.signal.addEventListener('abort', () => rejectIt(ctx.signal.reason)),
              ),
          },
        }),
      ],
      { signal: drain.signal },
    )
    const p = kernel.decide('helo', session, 'h')
    drain.abort()
    const out = await p
    assert.equal(out.decidedBy?.reason, 'error')
  })

  it('a signal read after the phase is already aborted; a sync phase aborts its signals at the end', () => {
    let early: AbortSignal | undefined
    let late: (() => AbortSignal) | undefined
    const { kernel, session } = setup([
      definePlugin({
        name: 's',
        hooks: {
          helo: (ctx) => {
            early = ctx.signal
            late = () => ctx.signal
          },
        },
      }),
      definePlugin({
        name: 't',
        hooks: {
          helo: (ctx) => {
            late = () => ctx.signal
          },
        },
      }),
    ])
    kernel.decide('helo', session, 'h')
    assert.equal(early?.aborted, true)
    assert.equal(late?.().aborted, true)
  })
})

describe('deny', () => {
  it('accept overrides a refusal and resumes the chain after the refusing plugin', () => {
    const { kernel, session, records } = setup([
      definePlugin({ name: 'no', hooks: { helo: () => reject(550, '5.7.1', 'no') } }),
      definePlugin({ name: 'yes', hooks: { helo: () => accept('ok') } }),
      definePlugin({
        name: 'override',
        hooks: {
          deny: (_ctx, denied) =>
            (denied as { decidedBy: { plugin: string } }).decidedBy.plugin === 'no' ? accept() : undefined,
        },
      }),
    ])
    const out = S(kernel.decide('helo', session, 'h'))
    assert.equal(out.decidedBy?.plugin, 'yes')
    assert.ok(records.some((r) => /no reject overridden by override in deny/.test(r.msg)))
  })

  it('an async deny chain that declines keeps the refusal', async () => {
    const { kernel, session } = setup([
      definePlugin({ name: 'no', hooks: { helo: () => tempfail(451, '4.7.1', 'later') } }),
      definePlugin({ name: 'd', hooks: { deny: async () => undefined } }),
    ])
    const out = await kernel.decide('helo', session, 'h')
    assert.equal(out.decidedBy?.plugin, 'no')
  })

  it('an async deny chain that accepts resumes', async () => {
    const { kernel, session } = setup([
      definePlugin({ name: 'no', hooks: { helo: () => tempfail(451, '4.7.1', 'later') } }),
      definePlugin({ name: 'd', hooks: { deny: async () => accept() } }),
    ])
    const out = await kernel.decide('helo', session, 'h')
    assert.equal(out.decision, undefined)
  })

  it('no deny chain, no deny hook, or a server target keeps the refusal', () => {
    const { kernel, session } = setup([definePlugin({ name: 'no', hooks: { helo: () => reject(550, '5.7.1', 'no') } })])
    assert.equal(S(kernel.decide('helo', session, 'h')).decision?.action, 'reject')
    const { deny: _d, ...rest } = hooks
    const { log } = recordLogger()
    const k2 = createKernel<TestHooks>({
      hooks: rest as HookTable<TestHooks>,
      plugins: [
        {
          binding: { plugin: 'no' as PluginName, scope: SERVER, args: {}, position: 0, legacy: false },
          definition: definePlugin({ name: 'no', hooks: { helo: () => reject(550, '5.7.1', 'no') } }),
          config: {},
        },
      ],
      services: new ServiceRegistry(),
      log,
    })
    assert.equal(S(k2.decide('helo', session, 'h')).decision?.action, 'reject')
  })
})

describe('checks and policy', () => {
  const spf = defineCheck({
    name: 'spf',
    phase: 'mail',
    needs: ['remote.ip', 'envelope.mailFrom'],
    defaults: { 'mfrom=fail': 'reject 550 5.7.23 SPF failed', 'mfrom=temperror': 'tempfail' },
    run: (_ctx, { ip }) => ({ mfrom: ip === '192.0.2.1' ? 'fail' : 'pass', tags: ['a', 'b'] }),
  })

  it('stores findings in results and applies the shipped default', () => {
    const { kernel, txn } = setup([spf])
    const out = S(kernel.decide('mail', txn, 'f'))
    assert.deepEqual(out.decision, reject(550, '5.7.23', 'SPF failed'))
    assert.equal(out.decidedBy?.reason, 'policy')
    assert.equal(out.decidedBy?.rule, 'mfrom=fail')
    assert.equal(out.decidedBy?.kind, 'check')
    assert.equal(txn.results.get('spf')?.mfrom, 'fail')
    assert.deepEqual(out.findings.of(spf), { mfrom: 'fail', tags: ['a', 'b'] })
    assert.deepEqual(out.findings.of('spf')?.mfrom, 'fail')
    assert.equal(out.findings.all().size, 1)
    assert.equal(out.findings.refs().length, 2)
  })

  it('an operator rule overrides the default; ignore skips the code policy; arrays match any element', () => {
    let policyRan = false
    const check = defineCheck({
      name: 'spf',
      phase: 'mail',
      needs: [],
      defaults: { 'mfrom=fail': 'reject' },
      run: () => ({ mfrom: 'fail' }),
      policy: () => {
        policyRan = true
        return accept()
      },
    })
    let { kernel, txn } = setup([{ def: check, rules: { 'mfrom=fail': 'ignore' } }])
    assert.equal(S(kernel.decide('mail', txn, 'f')).decision, undefined)
    assert.equal(policyRan, false)
    ;({ kernel, txn } = setup([
      defineCheck({
        name: 'tags',
        phase: 'mail',
        needs: [],
        run: () => ({ list: ['x', 'y'] }),
        defaults: { 'list=y': 'discard' },
      }),
    ]))
    assert.equal(S(kernel.decide('mail', txn, 'f')).decision?.action, 'discard')
  })

  it('runs the check policy when no rule matched, then phase policies with the proposal', async () => {
    const seen: unknown[] = []
    const { kernel, txn } = setup([
      defineCheck({
        name: 'score',
        phase: 'mail',
        needs: [],
        run: async () => ({ score: 7 }),
        policy: async (_ctx, f, all) => {
          seen.push(all.of('score'))
          return f.score > 5 ? reject(550, '5.7.1', 'spam') : undefined
        },
      }),
      definePolicy({ name: 'p1', phases: ['mail'], decide: (_ctx, _f, proposed) => void seen.push(proposed?.action) }),
      definePolicy({
        name: 'p2',
        phases: ['mail'],
        decide: async (_ctx, f) => (f.of('score') ? quarantineOf() : undefined),
      }),
      definePolicy({ name: 'p3', phases: ['mail'], decide: () => cont() as never }),
    ])
    const out = await kernel.decide('mail', txn, 'f')
    assert.deepEqual(seen, [{ score: 7 }, 'reject'])
    assert.equal(out.decision?.action, 'quarantine')
    assert.equal(out.decidedBy?.plugin, 'p2')
    assert.equal(out.decidedBy?.findings?.[0]?.key, 'score')
  })

  it('a hook decision is final: phase policies do not run', () => {
    const { kernel, txn } = setup([
      definePlugin({ name: 'allow', hooks: { mail: () => accept() } }),
      definePolicy({ name: 'p', phases: ['mail'], decide: () => reject(550, '5.7.1', 'x') }),
    ])
    assert.equal(S(kernel.decide('mail', txn, 'f')).decision?.action, 'accept')
  })

  it('skips on needs, on when (object and predicate), and records the skip', () => {
    const ran: string[] = []
    const mk = (name: string, extra: object) =>
      defineCheck({
        name,
        phase: 'mail',
        needs: [],
        run: () => {
          ran.push(name)
          return { ok: true }
        },
        ...extra,
      })
    const { kernel, txn, session } = setup([
      defineCheck({ name: 'first', phase: 'mail', needs: [], run: () => ({ r: 'x' }) }),
      mk('rel', { when: { relaying: true } }),
      mk('tls', { when: { tls: true } }),
      mk('auth', { when: { authenticated: true } }),
      mk('find', { when: { findings: { 'first.r': ['y', 'z'] } } }),
      mk('find2', { when: { findings: { 'first.r': 'x' } } }),
      mk('missing', { when: { findings: { 'nope.r': 'x' } } }),
      mk('pred', { when: () => false }),
      mk('pred2', { when: (ctx: { txn: unknown }) => ctx.txn !== null }),
      mk('all', { when: { relaying: false, tls: false, authenticated: false } }),
      defineCheck({
        name: 'needs',
        phase: 'mail',
        needs: ['helo'],
        run: () => {
          ran.push('needs')
          return {}
        },
      }),
    ])
    ;(session as { hello: unknown }).hello = null
    kernel.decide('mail', txn, 'f')
    assert.deepEqual(ran, ['pred2', 'all', 'find2'])
    assert.deepEqual(txn.results.get('rel')?.skip, ['when relaying'])
    assert.deepEqual(txn.results.get('needs')?.skip, ['needs helo'])
    assert.deepEqual(txn.results.get('pred')?.skip, ['when'])
  })

  it('runs checks in parallel and consumes them in order', async () => {
    const started: string[] = []
    const release = new Map<string, () => void>()
    const held = (name: string, v: string) =>
      defineCheck({
        name,
        phase: 'mail',
        needs: [],
        defaults: { 'v=bad': 'reject' },
        run: () => {
          started.push(name)
          return new Promise<{ v: string }>((r) => release.set(name, () => r({ v })))
        },
      })
    const { kernel, txn } = setup([held('a', 'ok'), held('b', 'bad'), held('c', 'bad')])
    const pending = kernel.decide('mail', txn, 'f')
    // Every check started before the first one settled: they overlap.
    assert.deepEqual(started, ['a', 'b', 'c'])
    release.get('c')?.()
    release.get('b')?.()
    await tick()
    release.get('a')?.()
    const out = await pending
    assert.equal(out.decidedBy?.plugin, 'b')
    assert.equal(out.decision?.action, 'reject')
    assert.deepEqual((out.decision as { text: string }).text, 'b: v=bad')
  })

  it('check crashes: sync throw, rejection, invalid findings, policy throw', async () => {
    const boom = () => {
      throw new Error('x')
    }
    for (const def of [
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: boom }),
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: async () => Promise.reject(new Error('r')) }),
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: () => null as never }),
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: () => ({}), policy: boom }),
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: () => ({}), policy: () => ({ x: 1 }) as never }),
    ]) {
      const { kernel, txn } = setup([def])
      const out = await kernel.decide('mail', txn, 'f')
      assert.equal(out.decidedBy?.reason, 'error')
    }
  })

  it('check results are findings whatever their keys: `action: reject` is a finding, not a decision', async () => {
    const { kernel, txn } = setup([
      defineCheck({ name: 'c', phase: 'mail', needs: [], run: () => ({ action: 'reject' }) }),
      defineCheck({
        name: 'd',
        phase: 'mail',
        needs: [],
        defaults: { 'action=reject': 'tempfail 451 4.7.1 by rule' },
        run: () => ({ action: 'reject' }),
      }),
    ])
    const out = await kernel.decide('mail', txn, 'f')
    assert.equal(txn.results.get('c')?.action, 'reject')
    assert.deepEqual(
      [out.decision?.action, out.decidedBy?.plugin, out.decidedBy?.rule],
      ['tempfail', 'd', 'action=reject'],
    )
  })

  it('a rejected check the walk never reached is dropped', async () => {
    const { kernel, txn } = setup([
      defineCheck({ name: 'a', phase: 'mail', needs: [], defaults: { 'x=1': 'reject' }, run: () => ({ x: 1 }) }),
      defineCheck({ name: 'b', phase: 'mail', needs: [], run: async () => Promise.reject(new Error('dropped')) }),
    ])
    assert.equal((await kernel.decide('mail', txn, 'f')).decidedBy?.plugin, 'a')
    await tick()
  })

  it('session-context checks read the session; a deferred check that fails skips', () => {
    const { kernel, session } = setup([
      defineCheck({
        name: 'h',
        phase: 'helo',
        needs: [],
        when: { relaying: false },
        run: (ctx) => ({ seen: ctx.results !== undefined }),
      }),
      defineCheck({
        name: 'later',
        phase: 'helo',
        needs: [],
        when: { findings: { 'h.seen': false } },
        run: () => ({ x: 1 }),
      }),
    ])
    kernel.decide('helo', session, 'h')
    assert.equal(session.results.get('h')?.seen, true)
    assert.deepEqual(session.results.get('later')?.skip, ['when h.seen'])
  })

  it('an invalid phase-policy return is a crash; a deny override of a policy decision leaves nothing', async () => {
    const c = setup([definePolicy({ name: 'p', phases: ['mail'], decide: () => cont() as never })])
    assert.equal(S(c.kernel.decide('mail', c.txn, 'f')).decision, undefined)
    const bad = setup([definePolicy({ name: 'p', phases: ['mail'], decide: () => 'x' as never })])
    assert.equal(S(bad.kernel.decide('mail', bad.txn, 'f')).decidedBy?.reason, 'error')
    const { kernel, txn } = setup([
      definePolicy({ name: 'p', phases: ['mail'], decide: () => reject(550, '5.7.1', 'p') }),
      definePlugin({ name: 'd', hooks: { deny: () => accept() } }),
    ])
    assert.equal(S(kernel.decide('mail', txn, 'f')).decision, undefined)
  })

  it('a rule key must be finding=value', () => {
    assert.throws(
      () =>
        setup([
          { def: defineCheck({ name: 'c', phase: 'mail', needs: [], run: () => ({}) }), rules: { bad: 'reject' } },
        ]),
      {
        code: 'POLICY_RULE_INVALID',
      },
    )
  })

  it('rejects an unknown need at boot', () => {
    assert.throws(
      () => setup([defineCheck({ name: 'n', phase: 'mail', needs: ['nope' as never], run: () => ({}) })]),
      /CHECK_NEED_UNKNOWN|needs 'nope'/,
    )
  })

  it('resolves core needs', () => {
    let input: unknown
    const { kernel, txn } = setup(
      [
        defineCheck({
          name: 'n',
          phase: 'mail',
          needs: ['remote.ip', 'helo', 'envelope.mailFrom'],
          run: (_ctx, i) => {
            input = i
            return {}
          },
        }),
      ],
      { needs: { extra: () => 1 } },
    )
    kernel.decide('mail', txn, 'f')
    assert.deepEqual(input, { ip: '192.0.2.1', helo: 'client.test', mailFrom: txn.mailFrom })
    const all = setup(
      [
        defineCheck({
          name: 'all',
          phase: 'mail',
          needs: ['remote.host', 'tls', 'auth', 'envelope.rcpts', 'headers', 'extra'] as never[],
          run: (_ctx, i) => {
            input = i
            return {}
          },
        }),
        defineCheck({ name: 'body', phase: 'mail', needs: ['body'] as never[], run: () => ({}) }),
      ],
      { needs: { extra: () => 1 } },
    )
    all.kernel.decide('mail', all.txn, 'f')
    assert.deepEqual(Object.keys(input as object), ['host', 'tls', 'auth', 'rcpts', 'headers', 'extra'])
    assert.deepEqual(all.txn.results.get('body')?.skip, ['needs body'])
  })
})

const quarantineOf = () => ({ action: 'quarantine', reason: 'score' }) as const

describe('provide and transform', () => {
  it('provide: first value wins, null is a value', async () => {
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { lookup: () => undefined } }),
      definePlugin({ name: 'b', hooks: { lookup: () => cont() as never } }),
      definePlugin({ name: 'c', hooks: { lookup: async () => null } }),
      definePlugin({ name: 'd', hooks: { lookup: () => 'late' } }),
    ])
    const out = await kernel.provide('lookup', session)
    assert.equal(out.value, null)
    assert.equal(out.decidedBy?.plugin, 'c')
    assert.deepEqual(setup([]).kernel.provide('lookup', session), {
      value: undefined,
      decision: undefined,
      decidedBy: null,
    })
  })

  it('provide: a refusal wins; a disallowed decision is a crash', () => {
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { lookup: () => reject(554, '5.7.1', 'no') } }),
    ])
    assert.equal(S(kernel.provide('lookup', session)).decision?.action, 'reject')
    const k2 = setup([definePlugin({ name: 'a', hooks: { lookup: () => accept() as never } })])
    assert.equal(S(k2.kernel.provide('lookup', k2.session)).decidedBy?.reason, 'error')
    const k3 = setup([definePlugin({ name: 'a', hooks: { lookup: () => Promise.reject(new Error('x')) } })])
    return Promise.resolve(k3.kernel.provide('lookup', k3.session)).then((o) =>
      assert.equal(o.decision?.action, 'tempfail'),
    )
  })

  it('provide: the deadline tempfails, or continues for on_error=continue', async () => {
    const { kernel, session } = setup(
      [definePlugin({ name: 'a', timeout_ms: 1, hooks: { lookup: () => new Promise(() => {}) } })],
      { deadlineMs: 1 },
    )
    assert.equal((await kernel.provide('lookup', session)).decidedBy?.reason, 'timeout')
    const k2 = setup(
      [definePlugin({ name: 'a', on_error: 'continue', hooks: { lookup: () => new Promise(() => {}) } })],
      { deadlineMs: 1 },
    )
    assert.equal((await k2.kernel.provide('lookup', k2.session)).decision, undefined)
    const k4 = setup([definePlugin({ name: 'a', timeout_ms: 1, hooks: { lookup: () => new Promise(() => {}) } })])
    assert.equal((await k4.kernel.provide('lookup', k4.session)).decidedBy?.reason, 'timeout')
    const k3 = setup([definePlugin({ name: 'a', hooks: { lookup: () => new Promise(() => {}) } })], { deadlineMs: 5 })
    const p = k3.kernel.provide('lookup', k3.session)
    k3.kernel.abort(k3.session)
    assert.equal((await p).value, undefined)
  })

  it('provide: the phase deadline tempfails a handler with no timeout_ms of its own', async () => {
    const { kernel, session } = setup([definePlugin({ name: 'a', hooks: { lookup: () => new Promise(() => {}) } })], {
      deadlineMs: 1,
    })
    const out = await kernel.provide('lookup', session)
    assert.equal(out.decision?.action, 'tempfail')
    assert.equal(out.decidedBy?.reason, 'timeout')
  })

  it('transform: each handler gets the previous value', async () => {
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { capabilities: (_ctx, v) => [...v, 'A'] } }),
      definePlugin({ name: 'b', hooks: { capabilities: () => undefined } }),
      definePlugin({ name: 'c', hooks: { capabilities: async (_ctx, v) => [...v, 'C'] } }),
    ])
    assert.deepEqual((await kernel.transform('capabilities', session, ['X'])).value, ['X', 'A', 'C'])
    assert.deepEqual(S(setup([]).kernel.transform('capabilities', session, ['X'])).value, ['X'])
    const k2 = setup([definePlugin({ name: 'a', hooks: { capabilities: () => reject(550, '5.0.0', 'x') } })])
    assert.equal(S(k2.kernel.transform('capabilities', k2.session, [])).decision?.action, 'reject')
  })
})

describe('lifecycle and observe', () => {
  it('lifecycle runs every handler; the first failure under tempfail ends it with the plugin named', async () => {
    const ran: string[] = []
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { rset: async () => void ran.push('a') } }),
      definePlugin({
        name: 'b',
        on_error: 'continue',
        hooks: {
          rset: () => {
            throw new Error('b')
          },
        },
      }),
      definePlugin({ name: 'c', hooks: { rset: () => 'bad' as never } }),
      definePlugin({ name: 'd', hooks: { rset: () => void ran.push('d') } }),
    ])
    const out = await kernel.lifecycle('rset', session)
    assert.deepEqual(ran, ['a'])
    assert.equal(out.failure?.plugin, 'c')
    assert.equal(out.failure?.failure, 'invalid-return')
    assert.equal(out.decision?.code, 451)
  })

  it('an empty lifecycle chain succeeds', () => {
    const { kernel, session } = setup([])
    assert.deepEqual(kernel.lifecycle('rset', session), { failure: null, decision: undefined, decidedBy: null })
  })

  it('lifecycle deadline: tempfail, or nothing under continue; abort', async () => {
    const k1 = setup([definePlugin({ name: 'a', hooks: { rset: () => new Promise(() => {}) } })], { deadlineMs: 1 })
    assert.equal((await k1.kernel.lifecycle('rset', k1.session)).failure?.failure, 'timeout')
    const k2 = setup(
      [definePlugin({ name: 'a', on_error: 'continue', hooks: { rset: () => new Promise(() => {}) } })],
      { deadlineMs: 1 },
    )
    assert.equal((await k2.kernel.lifecycle('rset', k2.session)).failure, null)
    const k3 = setup([definePlugin({ name: 'a', hooks: { rset: () => new Promise(() => {}) } })])
    const p = k3.kernel.lifecycle('rset', k3.session)
    k3.kernel.abort(k3.session)
    assert.equal((await p).failure, null)
  })

  it('a deadline with nothing pending (a deny chain) is a core timeout and cancels the deny phase', async () => {
    let denySignal: AbortSignal | undefined
    const { kernel, txn } = setup([
      definePlugin({ name: 'no', hooks: { rcpt: () => reject(550, '5.7.1', 'no') } }),
      definePlugin({
        name: 'd',
        on_error: 'continue',
        hooks: {
          deny: (ctx) => {
            denySignal = ctx.signal
            return new Promise(() => {})
          },
        },
      }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    assert.equal(out.decidedBy?.plugin, 'core')
    assert.equal(out.decidedBy?.reason, 'timeout')
    assert.equal(denySignal?.aborted, true)
  })

  it('observe returns at once and only logs errors', async () => {
    const ran: string[] = []
    const { kernel, session, records } = setup([
      definePlugin({
        name: 'a',
        hooks: {
          disconnect: (ctx) => {
            ran.push('a')
            assert.equal(ctx.signal.aborted, false)
            const [a, b] = [ctx.signal, ctx.signal]
            assert.equal(a, b)
            throw new Error('x')
          },
        },
      }),
      definePlugin({ name: 'b', hooks: { disconnect: async () => Promise.reject(new Error('y')) } }),
      definePlugin({ name: 'c', hooks: { disconnect: () => void ran.push('c') } }),
    ])
    kernel.observe('disconnect', session)
    setup([]).kernel.observe('disconnect', session)
    assert.deepEqual(ran, [])
    await tick()
    assert.deepEqual(ran, ['a', 'c'])
    assert.deepEqual(
      records.filter((r) => r.level === 'error').map((r) => r.msg),
      ['plugin a throw in hook disconnect', 'plugin b reject in hook disconnect'],
    )
  })

  it('observe settles once every handler has, and never rejects', async () => {
    const done: string[] = []
    const { kernel, session } = setup([
      definePlugin({
        name: 'slow',
        hooks: {
          disconnect: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20))
            done.push('slow')
          },
        },
      }),
      definePlugin({ name: 'bad', hooks: { disconnect: () => Promise.reject(new Error('y')) } }),
    ])
    await kernel.observe('disconnect', session)
    assert.deepEqual(done, ['slow'])
  })

  it('observe stops waiting at the hook deadline and says so', async () => {
    const { kernel, session, records } = setup(
      [definePlugin({ name: 'stuck', hooks: { disconnect: () => new Promise<undefined>(() => {}) } })],
      { deadlineMs: 20 },
    )
    await kernel.observe('disconnect', session)
    assert.deepEqual(
      records.filter((r) => r.level === 'warn').map((r) => r.msg),
      ['disconnect observers still running after 20 ms: not waited for'],
    )
  })

  it('observe has nothing to await without a handler', () => {
    const { kernel, session } = setup([])
    assert.equal(kernel.observe('disconnect', session), undefined)
  })
})

describe('scopes and plans', () => {
  it('flattens chains per scope; listener, sender and domain bindings apply only in their scope', () => {
    const ran: string[] = []
    const p = (name: string) => definePlugin({ name, hooks: { helo: () => void ran.push(name) } })
    const { kernel, session, log } = setup([
      p('all'),
      { def: p('sub'), binding: { scope: { kind: 'listener', name: 'submission' } } },
      { def: p('ex'), binding: { scope: { kind: 'sender', name: 'example.org' } } },
      { def: p('net'), binding: { scope: { kind: 'domain', name: 'example.net' } } },
    ])
    kernel.decide('helo', session, 'h')
    const other = makeSession(log, {
      scope: resolveScope({
        listener: 'submission',
        tenant: 't1',
        sender: 'example.org',
        recipientDomain: 'example.net',
        account: 'acc',
      }),
    })
    kernel.decide('helo', other, 'h')
    kernel.decide(
      'helo',
      makeSession(log, {
        scope: resolveScope({
          listener: 'submission',
          tenant: 't1',
          sender: 'example.org',
          recipientDomain: 'example.net',
          account: 'acc',
        }),
      }),
      'h',
    )
    assert.deepEqual(ran, ['all', 'all', 'sub', 'ex', 'net', 'all', 'sub', 'ex', 'net'])
    const plans = kernel.plans()
    assert.ok(plans.some((pl) => pl.hook === 'helo' && pl.entries.length === 4))
    assert.ok(plans.every((pl) => pl.entries.length > 0))
  })

  it('scopes the same bindings apply to share one plan, however many accounts run', () => {
    const ran: string[] = []
    const { kernel, log } = setup([
      definePlugin({ name: 'all', hooks: { helo: () => undefined } }),
      {
        def: definePlugin({ name: 'one', hooks: { helo: (_ctx, host) => void ran.push(host) } }),
        binding: { scope: { kind: 'account', name: 'acc1' } },
      },
    ])
    const helo = () => kernel.plans().filter((pl) => pl.hook === 'helo').length
    const booted = helo()
    for (let i = 0; i < 50; i++) {
      const session = makeSession(log, { scope: resolveScope({ listener: 'smtp', account: `acc${i}` }) })
      kernel.decide('helo', session, `h${i}`)
    }
    assert.deepEqual(ran, ['h1'])
    assert.equal(helo(), booted)
  })

  it('scopeProblem names a scoped binding whose hooks never see its scope', () => {
    const table = { ...hooks, lookup: { ...hooks.lookup, context: { ...sessionContext, scopes: ['domain'] as const } } }
    const bind = (kind: ScopeRef['kind'], legacy = false): PluginBinding => ({
      plugin: 'p' as PluginName,
      scope: { kind, name: kind === 'server' ? '*' : 'x.test' },
      args: {},
      position: 0,
      legacy,
    })
    const lookupOnly = definePlugin({ name: 'p', hooks: { init_master: () => undefined, lookup: () => null } })
    const smtp = definePlugin({ name: 'p', hooks: { lookup: () => null }, prioritized: { helo: [] } })
    assert.equal(scopeProblem(bind('domain'), lookupOnly, table), null)
    assert.equal(scopeProblem(bind('listener'), smtp, table), null)
    assert.equal(scopeProblem(bind('server'), null, table), null)
    assert.equal(
      scopeProblem(bind('domain'), smtp, table),
      'config/plugins [domain:x.test] p: [domain:] sections do not apply to its hooks helo yet',
    )
    assert.equal(
      scopeProblem(bind('tenant'), lookupOnly, table),
      'config/plugins [tenant:x.test] p: [tenant:] sections do not apply to its hooks lookup yet',
    )
    const v3Shaped = definePlugin({ name: 'p', prioritized: { no_such_hook: [] } })
    assert.match(scopeProblem(bind('domain'), v3Shaped, table) as string, /its hooks no_such_hook yet$/)
    const check = defineCheck({ name: 'p', phase: 'mail', needs: [], run: () => ({}) })
    const policy = definePolicy({ name: 'p', phases: ['rcpt', 'helo'], decide: () => undefined })
    assert.match(scopeProblem(bind('account'), check, table) as string, /its hooks mail yet$/)
    assert.match(scopeProblem(bind('account'), policy, table) as string, /its hooks rcpt, helo yet$/)
    assert.equal(
      scopeProblem(bind('domain', true), null, table),
      'config/plugins [domain:x.test] p: [domain:] sections do not apply to v3 plugins yet',
    )
  })

  it('enters the log scope for chains with a legacy or setup plugin', async () => {
    let inside: unknown
    const { kernel, session } = setup([
      definePlugin({
        name: 'withSetup',
        setup() {},
        hooks: {
          helo: async () => {
            await tick()
            inside = logScope.getStore()
          },
        },
      }),
    ])
    await kernel.decide('helo', session, 'h')
    assert.deepEqual(inside, { conn_id: session.id, trace_id: session.traceId })
  })

  it('publishes hook timings and decisions when subscribed, under their session', async () => {
    const hooksSeen: {
      plugin: string
      hook: string
      async: boolean
      durationMs: number
      session: string | null
      txn: string | null
    }[] = []
    const decisions: { session: string | null; txn: string | null }[] = []
    const onHook = (m: unknown) => void hooksSeen.push(m as (typeof hooksSeen)[number])
    const onDecision = (m: unknown) => void decisions.push(m as (typeof decisions)[number])
    diagnostics_channel.subscribe('haraka:hook', onHook)
    diagnostics_channel.subscribe('haraka:decision', onDecision)
    const { kernel, session } = setup([
      definePlugin({ name: 'a', hooks: { helo: async () => undefined } }),
      definePlugin({ name: 'b', hooks: { helo: () => disconnect() } }),
    ])
    await kernel.decide('helo', session, 'h')
    diagnostics_channel.unsubscribe('haraka:hook', onHook)
    diagnostics_channel.unsubscribe('haraka:decision', onDecision)
    assert.deepEqual(
      hooksSeen.map((h) => [h.plugin, h.hook, h.async, typeof h.durationMs, h.session, h.txn]),
      [
        ['a', 'helo', true, 'number', session.id, null],
        ['b', 'helo', false, 'number', session.id, null],
      ],
    )
    assert.deepEqual(
      decisions.map(({ session: s, txn: t }) => [s, t]),
      [[session.id, null]],
    )
  })

  it('an async hook publishes its total time once, under its transaction; one that times out publishes nothing', async () => {
    const hooksSeen: { plugin: string; txn: string | null; async: boolean; durationMs: number }[] = []
    const onHook = (m: unknown) => void hooksSeen.push(m as (typeof hooksSeen)[number])
    diagnostics_channel.subscribe('haraka:hook', onHook)
    const { kernel, txn } = setup([
      definePlugin({ name: 'slow', hooks: { rcpt: () => new Promise((r) => setTimeout(r, 20)) } }),
      definePlugin({ name: 'hang', timeout_ms: 5, hooks: { rcpt: () => new Promise(() => {}) } }),
    ])
    const out = await kernel.decide('rcpt', txn, 'a', 'b', 'c')
    await tick()
    diagnostics_channel.unsubscribe('haraka:hook', onHook)
    assert.equal(out.decidedBy?.reason, 'timeout')
    assert.equal(hooksSeen.length, 1)
    assert.equal(hooksSeen[0]?.plugin, 'slow')
    assert.equal(hooksSeen[0]?.txn, txn.id)
    assert.equal(hooksSeen[0]?.async, true)
    assert.ok((hooksSeen[0]?.durationMs ?? 0) >= 15)
  })

  it('a check publishes its findings or its skip under its transaction, and its time as a hook call', async () => {
    const checks: Record<string, unknown>[] = []
    const hooksSeen: { plugin: string; hook: string; async: boolean; txn: string | null }[] = []
    const onCheck = (m: unknown) => void checks.push(m as Record<string, unknown>)
    const onHook = (m: unknown) => void hooksSeen.push(m as (typeof hooksSeen)[number])
    diagnostics_channel.subscribe('haraka:check', onCheck)
    diagnostics_channel.subscribe('haraka:hook', onHook)
    const { kernel, txn } = setup(
      [
        defineCheck({ name: 'spf', phase: 'mail', needs: [], run: () => ({ mfrom: 'pass' }) }),
        defineCheck({ name: 'skipped', phase: 'mail', needs: [], when: { relaying: true }, run: () => ({ r: 1 }) }),
        // the phase deadline passes first: its findings are still published once they exist
        defineCheck({
          name: 'late',
          phase: 'mail',
          needs: [],
          run: () => new Promise<{ late: boolean }>((r) => setTimeout(() => r({ late: true }), 30)),
        }),
      ],
      { deadlineMs: 10 },
    )
    const out = await kernel.decide('mail', txn, 'f')
    assert.equal(out.decidedBy?.reason, 'timeout')
    assert.deepEqual(
      checks.map((c) => [c.plugin, c.skip]),
      [
        ['spf', undefined],
        ['skipped', 'when relaying'],
      ],
    )
    await new Promise((r) => setTimeout(r, 50))
    diagnostics_channel.unsubscribe('haraka:check', onCheck)
    diagnostics_channel.unsubscribe('haraka:hook', onHook)
    assert.deepEqual(
      checks.map((c) => [c.plugin, c.findings, c.skip, c.txn, c.session]),
      [
        ['spf', { mfrom: 'pass' }, undefined, txn.id, txn.session],
        ['skipped', undefined, 'when relaying', txn.id, txn.session],
        ['late', { late: true }, undefined, txn.id, txn.session],
      ],
    )
    assert.deepEqual(
      hooksSeen.map((h) => [h.plugin, h.hook, h.async, h.txn]),
      [
        ['spf', 'mail', false, txn.id],
        ['late', 'mail', true, txn.id],
      ],
    )
  })

  it('a check that throws or rejects is timed like any hook call; its findings are never published', async () => {
    const hooksSeen: { plugin: string; hook: string; async: boolean }[] = []
    const checks: Record<string, unknown>[] = []
    const onHook = (m: unknown) => void hooksSeen.push(m as (typeof hooksSeen)[number])
    const onCheck = (m: unknown) => void checks.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:hook', onHook)
    diagnostics_channel.subscribe('haraka:check', onCheck)
    const { kernel, txn } = setup([
      defineCheck({
        name: 'throws',
        phase: 'mail',
        needs: [],
        run: () => {
          throw new Error('sync')
        },
      }),
      defineCheck({ name: 'rejects', phase: 'mail', needs: [], run: () => Promise.reject(new Error('async')) }),
      defineCheck({ name: 'array', phase: 'mail', needs: [], run: () => [1, 2] as never }),
    ])
    try {
      await kernel.decide('mail', txn, 'f')
    } finally {
      diagnostics_channel.unsubscribe('haraka:hook', onHook)
      diagnostics_channel.unsubscribe('haraka:check', onCheck)
    }
    assert.deepEqual(
      hooksSeen.map((h) => [h.plugin, h.async]),
      [
        ['throws', false],
        ['array', false],
        ['rejects', true],
      ],
    )
    // an array is not findings: the walk reports it as invalid, nothing is published for it
    assert.deepEqual(checks, [])
  })
})
