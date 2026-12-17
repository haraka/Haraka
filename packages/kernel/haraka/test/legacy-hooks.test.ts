// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin params are untyped
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Address } from '@haraka/email-address'
import {
  type Decision,
  type PluginBinding,
  type PluginName,
  type RecordedDecision,
  reject,
  serverContext,
  sessionContext,
} from '#core'
import { createConnection, createTransaction } from '#v3'
import { deliveryContext } from '#outbound'
import type { DeliveryAttempt, DeliveryReport, MxHost, QueueItem } from '#queue'
import { makeAddress } from 'haraka/queue'
import { createTestKernel } from '@haraka/testing'
import * as constants from '@haraka/constants'
import { createHookTable } from '../src/hook-table.ts'
import type { HarakaHooks } from '../src/hooks.ts'
import { v3Hooks } from '../src/legacy/hooks.ts'
import { bindLegacy, legacyPluginDefinition, legacyVerdicts } from '../src/legacy/plugins.ts'

const C = constants as unknown as Record<string, number>
type Next = (rc?: number, msg?: unknown) => void
type Method = (this: unknown, next: Next, on: Record<string, any>, params: unknown) => unknown

const binding = {
  plugin: 'old' as PluginName,
  scope: { kind: 'server', name: '*' },
  args: {},
  position: 0,
  legacy: true,
}

/** A v3 plugin with one method per hook, as loadLegacyPlugin leaves it. */
const v3 = (methods: Record<string, Method>, shape: 'modern' | 'rfc2821' = 'modern') => ({
  name: 'old',
  timeout: 0,
  address_shape: shape,
  hooks: Object.fromEntries(Object.keys(methods).map((h) => [h, [`hook_${h}`]])),
  ...Object.fromEntries(Object.entries(methods).map(([h, m]) => [`hook_${h}`, m])),
})

const item = (over: Partial<QueueItem> = {}): QueueItem =>
  ({
    id: 'q1',
    traceId: 't1',
    tenant: null,
    destination: { class: 'remote', domain: 'example.test', transport: 'smtp', relay: null },
    mailFrom: new Address('<from@src.test>'),
    mailParams: {},
    rcpts: [
      { address: new Address('<a@example.test>'), params: {}, status: 'pending', attempts: 0 },
      { address: new Address('<b@example.test>'), params: {}, status: 'delivered', attempts: 1 },
    ],
    notes: { 'queue.wants': 'lmtp', queue: { wants: 'lmtp' } },
    origin: { session: null, txn: null, remoteIp: null, auth: null },
    size: 10,
    queuedAt: Date.now() - 5000,
    nextAttemptAt: 0,
    attempts: 2,
    tlsPolicy: null,
    tlsAttempts: [],
    dsn: {},
    priority: 0,
    ...over,
  }) as unknown as QueueItem

/** A kernel over the server's real hook table with one v3 plugin, and a target of every context kind. */
function rig(methods: Record<string, Method>, shape: 'modern' | 'rfc2821' = 'modern', queued: QueueItem = item()) {
  const table = createHookTable((txn) => run.sessionOf(txn))
  const def = legacyPluginDefinition(v3(methods, shape) as never, table as never, binding as PluginBinding, () => {})
  const run = createTestKernel<HarakaHooks>({
    hooks: table,
    plugins: [{ definition: def as never, binding: { legacy: true } }],
  })
  const session = run.session({ relaying: true })
  const txn = run.transaction(session)
  const conn = createConnection() as Record<string, any>
  conn.transaction = createTransaction('T1.1')
  conn.transaction.mail_from = new Address('<from@src.test>')
  conn.transaction.rcpt_to = [new Address('<a@example.test>')]
  bindLegacy(session, { connection: conn as never })
  const server = { name: 'mx.test', notes: {}, listeners: [], worker: 0 }
  const legacyServer = createConnection() as Record<string, any>
  bindLegacy(server, { connection: legacyServer as never })
  const attempt: DeliveryAttempt = { item: queued, attempt: 3, startedAt: Date.now() }
  const targetFor = (hook: string): unknown => {
    const ctx = table[hook as keyof HarakaHooks].context as unknown
    if (ctx === serverContext) return server
    if (ctx === sessionContext) return session
    if (ctx === deliveryContext) return attempt
    return txn
  }
  return { kernel: run.kernel, targetFor, conn, legacyServer, attempt, def }
}

const report: DeliveryReport = {
  host: 'mx.example.test',
  ip: '192.0.2.5',
  response: { code: 250, enhanced: '2.0.0', lines: ['Ok: queued as X1'] },
  delayMs: 10,
  port: 25,
  mode: 'SMTP',
  delivered: [{ address: new Address('<a@example.test>') as never, params: {}, status: 'delivered', attempts: 1 }],
  secured: true,
  authenticated: false,
  tls: null,
}

const DEST = { class: 'remote', domain: 'example.test', transport: 'smtp', relay: null }

/** A Resend bounce address an SRS forward rewrote: the local part is 100 octets, over RFC 5321 §4.5.3.1.1's 64. */
const SRS =
  'SRS0=BOe8vh5X=KA=rsend.launchvideos.app=010601a26d23ceeb-05ec981f-c202-40e2-9a0d-7b42f314b3e7-000000@emailitin.com'

const denied: RecordedDecision = {
  decision: reject(550, '5.7.1', 'no'),
  decidedBy: { plugin: 'native' as PluginName, hook: 'rcpt', kind: 'decide', scope: '*' } as never,
} as RecordedDecision

/** The v4 arguments each hook is called with; a hook added to v3Hooks without a row here fails the walk. */
const argsOf: Record<string, unknown[]> = {
  init_master: [],
  init_child: [],
  init_http: [],
  init_wss: [],
  log: [{ level: 'INFO', data: 'x' }],
  connect_init: [],
  lookup_rdns: [],
  connect: [],
  capabilities: [['PIPELINING']],
  unrecognized_command: ['XFOO', 'bar'],
  helo: ['client.test'],
  ehlo: ['client.test'],
  vrfy: ['someone'],
  noop: [],
  rset: [],
  quit: [],
  mail: [new Address('<from@src.test>'), { SIZE: '10', BODY: true }],
  rcpt: [{ address: new Address('<a@example.test>'), params: { NOTIFY: 'NEVER' } }],
  rcpt_ok: [new Address('<a@example.test>')],
  data: [],
  data_post: [],
  max_data_exceeded: [],
  queue: [],
  queue_outbound: [],
  queue_ok: [{ id: 'T1.1', text: 'queued' }, 'queued (T1.1)'],
  reset_transaction: [],
  disconnect: [],
  deny: [denied],
  pre_send_trans_email: [],
  send_email: [],
  route: [{ class: 'remote', domain: 'example.test', transport: 'smtp', relay: null }],
  get_mx: ['example.test'],
  deferred: [{ delayMs: 60_000, error: '451 try later', rcpts: [] }],
  bounce: [{ code: 550, enhanced: '5.1.1', lines: ['no such user'] }, item().rcpts.slice(0, 1)],
  delivered: [report],
}

async function call(kernel: any, kind: string, hook: string, target: unknown, args: unknown[]) {
  if (kind === 'observe') {
    kernel.observe(hook, target, ...args)
    await new Promise((resolve) => setImmediate(resolve))
    return undefined
  }
  if (kind === 'transform') return kernel.transform(hook, target, ...args)
  return kernel[kind](hook, target, ...args)
}

const expectedTarget = { connection: 'Connection', server: 'Connection', hmail: 'HMailItem' }

describe('every v3 hook has a v3 call shape (legacy/hooks.ts)', () => {
  const table = createHookTable(() => null as never)
  const signatures = v3Hooks(legacyVerdicts)

  it('covers each hook v3.4.2 runs, all of them in the server hook table', () => {
    for (const hook of Object.keys(signatures)) assert.ok(hook in table, `${hook} is not in the v4 hook table`)
    assert.deepEqual(Object.keys(signatures).sort(), Object.keys(argsOf).sort())
  })

  for (const [hook, sig] of Object.entries(signatures)) {
    it(`${hook}: runs on the ${sig.on} the kernel's ${table[hook as keyof HarakaHooks].kind} context provides`, async () => {
      const seen: { on: string; params: unknown }[] = []
      const { kernel, targetFor } = rig({
        [hook](next, on, params) {
          seen.push({ on: on.constructor.name, params })
          next()
        },
      })
      const kind = table[hook as keyof HarakaHooks].kind
      const out = await call(kernel, kind, hook, targetFor(hook), argsOf[hook] as unknown[])
      assert.equal(seen.length, 1, `${hook} did not run`)
      assert.equal(seen[0]?.on, expectedTarget[sig.on])
      assert.notEqual(out?.decidedBy?.reason, 'error', `${hook} crashed`)
      assert.equal(out?.failure ?? null, null)
    })
  }
})

describe('v3 outbound hooks on the HMailItem (hmail.js semantics)', () => {
  it('hmail carries todo over the queue item; todo.notes is a haraka-notes object', async () => {
    let hmail: Record<string, any> = {}
    const { kernel, attempt } = rig({
      send_email(next, h) {
        hmail = h
        h.loginfo('sending')
        next()
      },
    })
    assert.equal((await kernel.decide('send_email', attempt)).decision, undefined)
    assert.equal(hmail.todo.domain, 'example.test')
    assert.equal(hmail.todo.mail_from.address, 'from@src.test')
    assert.deepEqual(
      hmail.todo.rcpt_to.map((a: Address) => a.address),
      ['a@example.test'],
    )
    assert.equal(hmail.todo.notes.get('queue.wants'), 'lmtp')
    assert.equal(hmail.todo.uuid, 'q1')
    assert.equal(hmail.num_failures, 2)
    assert.equal(hmail.path, null)
    assert.equal(hmail.filename, 'q1')
  })

  it('address shape follows the plugin (rfc2821: address() is a method)', async () => {
    let rcpt: any
    const { kernel, attempt } = rig(
      {
        send_email(next, h) {
          rcpt = h.todo.rcpt_to[0]
          next()
        },
      },
      'rfc2821',
    )
    await kernel.decide('send_email', attempt)
    assert.equal(rcpt.address(), 'a@example.test')
  })

  it('an SRS sender or recipient with a 100-octet local part is what the hooks see, as v3 delivered it', async () => {
    type Seen = { address: string | (() => string) }
    const addr = (a: Seen): string => (typeof a.address === 'function' ? a.address() : a.address)
    const at = SRS.lastIndexOf('@')
    const srs = makeAddress({ address: SRS, user: SRS.slice(0, at), host: SRS.slice(at + 1), original: SRS })
    assert.equal((srs.user as string).length, 100)
    for (const shape of ['modern', 'rfc2821'] as const) {
      const seen: string[][] = []
      const note = (addresses: Seen[]) => void seen.push(addresses.map(addr))
      const queued = item({ mailFrom: srs, rcpts: [{ address: srs, params: {}, status: 'pending', attempts: 0 }] })
      const { kernel, attempt } = rig(
        {
          send_email(next, h) {
            note([h.todo.mail_from, ...h.todo.rcpt_to])
            next()
          },
          bounce(next, _h, err: any) {
            note(err.bounced_rcpt)
            next()
          },
          delivered(next, _h, params: any) {
            note(params[6])
            next()
          },
        },
        shape,
        queued,
      )
      await kernel.decide('send_email', attempt)
      await kernel.decide('bounce', attempt, { code: 550, enhanced: '5.1.1', lines: ['no such user'] }, queued.rcpts)
      kernel.observe('delivered', attempt, { ...report, delivered: queued.rcpts })
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(seen, [[SRS, SRS], [SRS], [SRS]], shape)
    }
  })

  it('a queued address that is no address, even in postel mode, bounces for good; the hooks never see the item', async () => {
    const garbage = makeAddress({
      address: 'not an address',
      user: 'not an address',
      host: null,
      original: 'not an address',
    })
    const rcpt = { address: garbage, params: {}, status: 'pending', attempts: 0 } as QueueItem['rcpts'][number]
    const reply = { code: 550, enhanced: '5.1.1' as const, lines: ['no'] }
    for (const [bad, enhanced, role] of [
      [{ rcpts: [rcpt] }, '5.1.3', 'recipient'],
      [{ mailFrom: garbage }, '5.1.7', 'sender'],
    ] as const) {
      let ran = 0
      const methods = Object.fromEntries(
        ['send_email', 'route', 'get_mx', 'deferred', 'bounce', 'delivered'].map((h) => [
          h,
          (next: Next) => {
            ran++
            next()
          },
        ]),
      )
      const { kernel, attempt } = rig(methods, 'modern', item(bad))
      assert.equal((await kernel.decide('send_email', attempt)).decision, undefined)
      const route = await kernel.transform('route', attempt, DEST as never)
      const mx = await kernel.provide('get_mx', attempt, 'example.test')
      for (const [hook, out] of [
        ['route', route],
        ['get_mx', mx],
      ] as const) {
        const d = out.decision as { action: string; code: number; enhanced: string; text: string } | undefined
        assert.deepEqual([d?.action, d?.code, d?.enhanced], ['reject', 550, enhanced])
        assert.ok(d?.text.startsWith(`Invalid ${role} address in queue: <not an address>: `), `${hook}: ${d?.text}`)
      }
      assert.equal(
        (await kernel.decide('deferred', attempt, { delayMs: 60_000, error: 'busy', rcpts: [] })).decision,
        undefined,
      )
      assert.equal((await kernel.decide('bounce', attempt, reply, [])).decision, undefined)
      kernel.observe('delivered', attempt, report)
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(ran, 0, 'a hook saw the item')
    }
  })

  it('send_email: DELAY <seconds> is a tempfail with retryAfter; OK and DENY go on to get_mx', async () => {
    const answers: [number, unknown][] = [
      [C.delay as number, 30],
      [C.ok as number, undefined],
      [C.deny as number, 'x'],
    ]
    const got: unknown[] = []
    for (const [rc, msg] of answers) {
      const { kernel, attempt } = rig({ send_email: (next) => next(rc, msg) })
      const d = (await kernel.decide('send_email', attempt)).decision as
        | (Decision & { retryAfter?: number })
        | undefined
      got.push(d && [d.action, d.retryAfter])
    }
    assert.deepEqual(got, [['tempfail', 30], undefined, undefined])
  })

  it('get_mx: MX objects, strings, arrays and URLs become MX hosts; DENY bounces, DENYSOFT defers', async () => {
    const cases: [unknown, Partial<MxHost>[]][] = [
      [{ exchange: '192.0.2.1', port: '2525', priority: 5 }, [{ exchange: '192.0.2.1', port: 2525, priority: 5 }]],
      ['mx.example.test:587', [{ exchange: 'mx.example.test', port: 587, lmtp: false }]],
      ['[192.0.2.9]', [{ exchange: '192.0.2.9', port: 25 }]],
      ['lmtp://u:p@store.test', [{ exchange: 'store.test', port: 24, lmtp: true, auth: { user: 'u', pass: 'p' } }]],
      [
        [
          { exchange: 'a.test', using_lmtp: true, port: 24, auth_user: 'u', auth_pass: 'p', auth_type: 'plain' },
          'b.test',
        ],
        [
          { exchange: 'a.test', lmtp: true, auth: { user: 'u', pass: 'p', mechanism: 'PLAIN' } },
          { exchange: 'b.test', port: 25 },
        ],
      ],
      [{ exchange: 'c.test', bind: '192.0.2.77' }, [{ exchange: 'c.test', bindIp: '192.0.2.77', fromDns: false }]],
      // v3 #3677: mx.tls overrides outbound.ini tls for that MX; v3's `verified` is v4's `verify`
      [
        [
          { exchange: 'd.test', tls: 'Verified' },
          { exchange: 'e.test', tls: 'none' },
          { exchange: 'f.test', tls: 'bogus' },
        ],
        [{ exchange: 'd.test', tls: 'verify' }, { tls: 'none' }, { tls: undefined }],
      ],
    ]
    for (const [answer, want] of cases) {
      const { kernel, attempt } = rig({
        get_mx(next, _h, domain) {
          assert.equal(domain, 'example.test')
          next(C.ok, answer)
        },
      })
      const out = await kernel.provide('get_mx', attempt, 'example.test')
      assert.equal(out.value?.length, want.length, JSON.stringify(answer))
      want.forEach((w, i) => {
        for (const [k, v] of Object.entries(w))
          assert.deepEqual((out.value as any)[i][k], v, `${JSON.stringify(answer)} ${k}`)
      })
    }
    const deny = rig({ get_mx: (next) => next(C.deny) })
    const d = (await deny.kernel.provide('get_mx', deny.attempt, 'example.test')).decision as any
    assert.deepEqual([d.action, d.code, d.enhanced], ['reject', 550, '5.1.2'])
    const soft = rig({ get_mx: (next) => next(C.denysoft) })
    const s = (await soft.kernel.provide('get_mx', soft.attempt, 'example.test')).decision as any
    assert.deepEqual([s.action, s.code], ['tempfail', 450])
    const none = rig({ get_mx: (next) => next() })
    const n = await none.kernel.provide('get_mx', none.attempt, 'example.test')
    assert.deepEqual([n.value, n.decision], [undefined, undefined])
  })

  it('get_mx: an OK without an exchange, or a unix socket path, is a plugin crash (the attempt defers)', async () => {
    for (const answer of [undefined, { path: '/run/lmtp', exchange: 'x' }]) {
      const { kernel, attempt } = rig({ get_mx: (next) => next(C.ok, answer) })
      const out = await kernel.provide('get_mx', attempt, 'example.test')
      assert.equal(out.decision?.action, 'tempfail')
      assert.equal(out.decidedBy?.reason, 'error')
    }
  })

  it('deferred: params { delay, err }, num_failures counts this failure; OK drops, DENYSOFT <s> reschedules', async () => {
    const seen: unknown[] = []
    const verdict = async (rc?: number, msg?: unknown) => {
      const { kernel, attempt } = rig({
        deferred(next, h, params) {
          seen.push([h.num_failures, params])
          next(rc, msg)
        },
      })
      const d = (await kernel.decide('deferred', attempt, { delayMs: 60_000, error: 'busy', rcpts: [] }))
        .decision as any
      return d && [d.action, d.retryAfter]
    }
    assert.equal(await verdict(), undefined)
    assert.deepEqual(await verdict(C.ok), ['discard', undefined])
    assert.deepEqual(await verdict(C.deny), ['discard', undefined])
    assert.deepEqual(await verdict(C.denysoft, '120'), ['tempfail', 120])
    assert.equal(await verdict(C.denysoft, 'later'), undefined)
    assert.deepEqual(seen[0], [3, { delay: 60, err: 'busy' }])
  })

  it('bounce: an Error with bounced_rcpt; any verdict but CONT suppresses the DSN', async () => {
    let err: any
    const { kernel, attempt } = rig({
      bounce(next, h, e) {
        err = e
        assert.equal(h.bounce_error, e)
        next(C.ok)
      },
    })
    const reply = { code: 550, enhanced: '5.1.1' as const, lines: ['no such user'] }
    const d = (await kernel.decide('bounce', attempt, reply, attempt.item.rcpts.slice(0, 1))).decision
    assert.equal(d?.action, 'discard')
    assert.ok(err instanceof Error)
    const bounced = (err as Error & { bounced_rcpt: Address[] }).bounced_rcpt
    assert.equal(err.message, '550 5.1.1 no such user')
    assert.deepEqual(
      bounced.map((a) => a.address),
      ['a@example.test'],
    )
    const cont = rig({ bounce: (next) => next() })
    assert.equal((await cont.kernel.decide('bounce', cont.attempt, reply, [])).decision, undefined)
  })

  it('delivered: [host, ip, response, delay, port, mode, ok_recips, secured, authenticated]', async () => {
    let params: any
    const { kernel, attempt } = rig({
      delivered(next, _h, p) {
        params = p
        next()
      },
    })
    kernel.observe('delivered', attempt, report)
    await new Promise((resolve) => setImmediate(resolve))
    const [host, ip, response, delay, port, mode, ok, secured, authenticated] = params
    assert.deepEqual(
      [host, ip, response, port, mode, secured, authenticated],
      ['mx.example.test', '192.0.2.5', 'Ok: queued as X1', 25, 'SMTP', true, false],
    )
    assert.ok(delay >= 5 && delay < 60)
    assert.deepEqual(
      ok.map((a: Address) => a.address),
      ['a@example.test'],
    )
  })

  it('pre_send_trans_email: next, connection with the transaction; a DENY is ignored as in v3', async () => {
    let txn: unknown
    const { kernel, targetFor, conn } = rig({
      pre_send_trans_email(next, c) {
        txn = c.transaction
        next(C.deny, 'ignored')
      },
    })
    const out = await kernel.lifecycle(
      'pre_send_trans_email',
      targetFor('pre_send_trans_email') as never,
      null as never,
    )
    assert.equal(txn, conn.transaction)
    assert.equal(out.decision, undefined)
  })

  it('a v3 hook outside v3.4.2 is not wrapped', () => {
    const { def } = rig({ frobnicate: (next) => next(), tls_cert: (next) => next() })
    assert.deepEqual(Object.keys(def.prioritized ?? {}), [])
  })
})

describe('v3 route hook (haraka/Haraka#3716)', () => {
  const dest = { class: 'remote', domain: 'example.test', transport: 'smtp', relay: null, campaign: 'c1' } as const

  /** A kernel with one v3 plugin per method, in order, each answering the route hook. */
  function routes(...methods: Method[]) {
    const table = createHookTable(() => undefined as never)
    const plugins = methods.map((m, i) => ({
      definition: legacyPluginDefinition(
        { ...v3({ route: m }), name: `r${i}` } as never,
        table as never,
        { ...binding, plugin: `r${i}` } as PluginBinding,
        () => {},
      ) as never,
      binding: { legacy: true },
    }))
    const run = createTestKernel<HarakaHooks>({ hooks: table, plugins })
    const attempt: DeliveryAttempt = { item: item(), attempt: 0, startedAt: Date.now() }
    return run.kernel.transform('route', attempt, dest as never)
  }

  it('offers v3 the read-only route; next() keeps the destination', async () => {
    let seen: any
    const out = await routes((next, _h, route) => {
      seen = route
      next()
    })
    assert.deepEqual(seen, { domain: 'example.test', transport: 'smtp', relay: null })
    assert.equal(Object.isFrozen(seen), true)
    assert.equal(out.value, dest)
    assert.equal(out.decision, undefined)
  })

  it('OK merges the changes: a relay host and port (25 by default), a domain, a transport', async () => {
    const value = async (changes: unknown) => (await routes((next) => next(C.ok, changes))).value as any
    assert.deepEqual(await value({ relay: { host: 'smarthost.example.net', port: 587 } }), {
      ...dest,
      relay: { host: 'smarthost.example.net', port: 587 },
    })
    assert.deepEqual((await value({ relay: { host: 'h.test' }, transport: 'lmtp' })).relay, {
      host: 'h.test',
      port: 25,
    })
    assert.equal((await value({ relay: { host: 'h.test' }, transport: 'lmtp' })).transport, 'lmtp')
    assert.equal((await value({ domain: 'example.net' })).domain, 'example.net')
    assert.equal((await routes((next) => next(C.ok, { relay: null }))).value?.relay, null)
    assert.deepEqual(await value(undefined), dest)
  })

  it('OK is final: the route hooks after it do not run', async () => {
    let later = false
    const out = await routes(
      (next) => next(C.ok, { relay: { host: 'first.test', port: 24 }, transport: 'lmtp' }),
      (next) => {
        later = true
        next(C.ok, { relay: { host: 'second.test', port: 25 } })
      },
    )
    assert.equal(later, false)
    assert.deepEqual((out.value as any).relay, { host: 'first.test', port: 24 })
  })

  it('a relay with no host defers; DENYSOFT defers; DENY bounces', async () => {
    const decision = async (rc: number | undefined, msg?: unknown) => {
      const d = (await routes((next) => next(rc, msg))).decision as any
      return [d.action, d.code, d.enhanced, d.text]
    }
    for (const relay of [{ port: 25 }, 'smtp://[bad']) {
      assert.deepEqual(await decision(C.ok, { relay }), ['tempfail', 451, '4.3.0', 'Invalid route for example.test'])
    }
    assert.deepEqual(await decision(C.denysoft), ['tempfail', 450, '4.1.2', 'Temporary routing error for example.test'])
    assert.deepEqual(await decision(C.deny), ['reject', 550, '5.1.2', 'No route for example.test'])
  })

  it('a relay is anything get_mx answers, with its MX options (haraka/Haraka#3721)', async () => {
    const relay = async (r: unknown) => ((await routes((next) => next(C.ok, { relay: r }))).value as any).relay
    // haraka-plugin-relay force_routing (relay#10): its nexthop
    assert.deepEqual(await relay('other-server:2525'), { host: 'other-server', port: 2525 })
    // haraka-plugin-qmail-deliverable (#33): an LMTP MX from queue.next_hop, with its credentials
    assert.deepEqual(
      await relay({
        using_lmtp: true,
        exchange: '127.1.1.1',
        port: 23,
        priority: 0,
        auth_type: 'plain',
        auth_user: 'user',
        auth_pass: 'pass',
      }),
      { host: '127.1.1.1', port: 23, lmtp: true, auth: { user: 'user', pass: 'pass', mechanism: 'PLAIN' } },
    )
    // haraka-plugin-recipient-routes (#42): an MX parsed from its lmtp:// route, the port a string
    assert.deepEqual(await relay({ exchange: 'mail.example.com', port: '2525', using_lmtp: true }), {
      host: 'mail.example.com',
      port: 2525,
      lmtp: true,
    })
    assert.deepEqual(await relay('lmtp://u:s3cret@10.0.0.2:2400'), {
      host: '10.0.0.2',
      port: 2400,
      lmtp: true,
      auth: { user: 'u', pass: 's3cret' },
    })
    assert.deepEqual(await relay({ host: 'h.test', bind: '192.0.2.5', tls: 'verified' }), {
      host: 'h.test',
      port: 25,
      bindIp: '192.0.2.5',
      tls: 'verify',
    })
    assert.deepEqual(await relay('lmtp://h.test'), { host: 'h.test', port: 24, lmtp: true })
  })

  it('a relay to a unix socket path, or a bad port, is a plugin crash (the attempt defers)', async () => {
    for (const relay of [{ path: '/run/dovecot/lmtp' }, { host: 'h.test', port: 70_000 }]) {
      const out = await routes((next) => next(C.ok, { relay, transport: 'lmtp' }))
      assert.equal(out.decision?.action, 'tempfail', JSON.stringify(relay))
      assert.equal(out.decidedBy?.reason, 'error')
    }
  })
})
