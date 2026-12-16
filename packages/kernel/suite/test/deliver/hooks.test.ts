import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type AnyPluginDefinition,
  definePluginFor,
  discard,
  quarantine,
  reject,
  scopeProblem,
  tempfail,
  accept,
} from 'haraka/core'
import { createTestKernel } from '@haraka/testing'
import { assertLogIds, LogCapture, marksFromChannels, writerSource } from '../../../../../tools/log-ids/index.ts'
import {
  createDeliverService,
  type DeliverHooks,
  deliverHookTable,
  localDeliveryContext,
  type RecipientOutcome,
} from '../../src/deliver/index.ts'
import { memoryDirectory } from './support/directory.ts'
import { bodyOf, counts, logger, makeItem, memoryStore, stored } from './support/harness.ts'

const definePlugin = definePluginFor<DeliverHooks>()

const directory = () =>
  memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
    ],
    domains: [{ name: 'example.com' }],
  })

function setup(plugins: AnyPluginDefinition[], onLine?: (line: string) => void) {
  const tk = createTestKernel<DeliverHooks>({ hooks: deliverHookTable, plugins, ...(onLine && { onLine }) })
  const store = memoryStore()
  const { log, lines } = logger(onLine)
  const service = createDeliverService({ directory: directory(), store, log, kernel: tk.kernel })
  return { service, store, lines, tk }
}

const one = async (s: ReturnType<typeof setup>, rcpt = 'alice@example.com', notes = {}) =>
  (await s.service.deliver(makeItem([rcpt], { notes }), bodyOf())).get(rcpt) as RecipientOutcome

const code = (o: RecipientOutcome) => ('reply' in o ? `${o.reply.code} ${o.reply.enhanced}` : o.outcome)

describe('deliver hooks', () => {
  it('the hook table names every DeliverHooks entry with its kind', () => {
    assert.deepEqual(Object.fromEntries(Object.entries(deliverHookTable).map(([k, v]) => [k, v.kind])), {
      deliver_resolve: 'provide',
      deliver_sieve: 'transform',
      deliver_classify: 'decide',
      deliver_encrypt: 'transform',
      delivered_local: 'observe',
    })
  })

  it('config/plugins [tenant:], [domain:] and [account:] sections reach the delivery hooks', () => {
    const plugin = definePlugin({
      name: 'p',
      hooks: { deliver_classify: () => undefined, delivered_local: () => undefined },
    })
    for (const kind of ['tenant', 'domain', 'account'] as const) {
      const binding = { plugin: 'p' as never, scope: { kind, name: 'x' }, args: {}, position: 0, legacy: false }
      assert.equal(scopeProblem(binding, plugin, deliverHookTable as never), null)
    }
  })

  it('the context view scopes a delivery to its recipient and binds queue and txn ids', () => {
    const item = { ...makeItem(['alice@example.com']), tenant: 't1' as never }
    const rcpt = {
      address: item.rcpts[0]?.address as never,
      resolution: { type: 'unknown' } as const,
      principal: null,
      account: 'alice' as never,
      detail: null,
    }
    const view = localDeliveryContext.view({ item, rcpt, index: null as never })
    assert.equal(view.key, item)
    assert.deepEqual(
      view.scope.chain.map((r) => `${r.kind}:${r.name}`),
      ['server:*', 'listener:deliver', 'tenant:t1', 'domain:example.com', 'account:alice'],
    )
    assert.deepEqual(view.logContext, {
      queue_id: item.id,
      trace_id: item.traceId,
      txn_id: item.origin.txn,
      tenant: 't1',
      account: 'alice',
    })
    const bare = { ...item, tenant: null, origin: { ...item.origin, txn: null } }
    assert.deepEqual(
      localDeliveryContext.view({ item: bare, rcpt: { ...rcpt, account: null }, index: null as never }).logContext,
      {
        queue_id: item.id,
        trace_id: item.traceId,
      },
    )
  })

  it('deliver_resolve plugins resolve, refuse or defer addresses the directory does not know', async () => {
    const s = setup([
      definePlugin({
        name: 'aliases',
        hooks: {
          deliver_resolve: (_ctx, address) => {
            if (address.user === 'plugin') return { type: 'alias', targets: ['bob@example.com'] }
            if (address.user === 'blocked') return reject(550, '5.7.1', 'blocked')
            if (address.user === 'later') return tempfail(451, '4.3.0', 'later')
            if (address.user === 'nobody') return { type: 'unknown' }
            return undefined
          },
        },
      }),
    ])
    assert.equal((await one(s, 'plugin@example.com')).outcome, 'stored')
    assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 1 })
    assert.equal(code(await one(s, 'blocked@example.com')), '550 5.7.1')
    assert.equal(code(await one(s, 'later@example.com')), '451 4.3.0')
    assert.equal(code(await one(s, 'nobody@example.com')), '550 5.1.1')
    assert.equal(code(await one(s, 'other@example.com')), '550 5.1.1')
  })

  it('deliver_classify decides: accept over the junk default, quarantine, reject, tempfail, discard', async () => {
    const cases: [
      (
        | ReturnType<typeof accept>
        | ReturnType<typeof reject>
        | ReturnType<typeof tempfail>
        | ReturnType<typeof discard>
        | ReturnType<typeof quarantine>
      ),
      string,
      Record<string, number>,
    ][] = [
      [accept(), 'stored', { INBOX: 1 }],
      [quarantine('spam'), 'stored', { Junk: 1 }],
      [quarantine('suspicious', 'Quarantine'), 'stored', { Quarantine: 1 }],
      [reject(550, '5.7.1', 'virus', { dsn: { action: 'failed', status: '5.7.1' } }), '550 5.7.1', {}],
      [reject(554, '5.7.0', 'policy'), '554 5.7.0', {}],
      [tempfail(451, '4.7.1', 'greylisted'), '451 4.7.1', {}],
      [discard(), 'discarded', {}],
      [discard('silently'), 'discarded', {}],
    ]
    for (const [decision, expected, boxes] of cases) {
      const s = setup([definePlugin({ name: 'policy', hooks: { deliver_classify: () => decision } })])
      const o = await one(s, 'alice@example.com', { spam: true })
      assert.equal(code(o), expected, JSON.stringify(decision))
      if (o.outcome === 'discarded')
        assert.equal(o.reason, decision.action === 'discard' ? (decision.reason ?? 'classify') : '')
      if (Object.keys(boxes).length) assert.deepEqual(await counts(s.store, 'alice'), boxes)
    }
  })

  it('deliver_sieve transforms the actions, deliver_encrypt the bytes, delivered_local observes', async () => {
    const observed: RecipientOutcome[] = []
    const s = setup([
      definePlugin({
        name: 'extra',
        hooks: {
          deliver_sieve: (_ctx, actions) => [...actions, { action: 'fileinto', mailbox: 'Copy', create: true }],
          deliver_encrypt: (_ctx, bytes, principal) =>
            bytes
              .pipeThrough(new TextDecoderStream())
              .pipeThrough(
                new TransformStream<string, string>({ transform: (c, out) => out.enqueue(`${principal}:${c}`) }),
              )
              .pipeThrough(new TextEncoderStream()),
          delivered_local: (ctx, outcome) => {
            observed.push(outcome)
            ctx.log.info('observed')
          },
        },
      }),
    ])
    assert.equal((await one(s)).outcome, 'stored')
    assert.deepEqual(await counts(s.store, 'alice'), { INBOX: 1, Copy: 1 })
    assert.match(await stored(s.store, 'alice', 'INBOX'), /^alice:From: sender/)
    await new Promise((r) => setImmediate(r))
    assert.equal(observed[0]?.outcome, 'stored')
  })

  it('a crashing plugin defers the recipient (00 §9.1), and a broken byte stream aborts the blob', async () => {
    for (const hooks of [
      {
        deliver_classify: () => {
          throw new Error('boom')
        },
      },
      {
        deliver_sieve: () => {
          throw new Error('boom')
        },
      },
      {
        deliver_encrypt: () => {
          throw new Error('boom')
        },
      },
      {
        deliver_resolve: () => {
          throw new Error('boom')
        },
      },
    ]) {
      const s = setup([definePlugin({ name: 'crash', hooks })])
      const rcpt = 'deliver_resolve' in hooks ? 'ghost@example.com' : 'alice@example.com'
      assert.equal(code(await one(s, rcpt)), '451 4.3.0', Object.keys(hooks)[0])
    }
    const broken = setup([
      definePlugin({
        name: 'broken',
        hooks: {
          deliver_encrypt: () =>
            new ReadableStream<Uint8Array>({
              pull(c) {
                c.error(new Error('cipher failed'))
              },
            }),
        },
      }),
    ])
    assert.equal(code(await one(broken)), '451 4.3.0')
  })

  it('every log line carries the queue id or a scope (00 §3.2.14)', async () => {
    const source = writerSource()
    const capture = new LogCapture([source])
    const stop = marksFromChannels(capture)
    try {
      const s = setup(
        [definePlugin({ name: 'talker', hooks: { deliver_classify: (ctx) => void ctx.log.info('classifying') } })],
        source.write,
      )
      const item = makeItem(['alice@example.com', 'nobody@example.com'])
      await s.service.deliver(item, bodyOf())
      capture.stop()
      assert.ok(capture.lines.length >= 3)
      assert.ok(capture.lines.some((l) => l.includes('classifying') && l.includes('"account":"alice"')))
      assert.ok(
        capture.lines.every(
          (l) => l.includes(`"queue_id":"${item.id}"`) && l.includes(`"txn_id":"${item.origin.txn}"`),
        ),
      )
      assertLogIds(capture)
    } finally {
      stop()
    }
  })
})
