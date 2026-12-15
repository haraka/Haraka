import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  createScopedLogger,
  type DecideSpec,
  defineCheckFor,
  definePluginFor,
  dnsServiceRef,
  type HookTable,
  jsonSink,
  reject,
  sessionContext,
  type SessionContext,
  transactionContext,
  type TransactionContext,
  type Verdict,
  type Address,
} from 'haraka/core'
import { createTestKernel } from '@haraka/testing'
import { assertLogIds, LogCapture, writerSource } from '../../../../tools/log-ids/index.ts'

interface Hooks {
  helo: DecideSpec<SessionContext, [host: string], Verdict>
  mail: DecideSpec<TransactionContext, [from: string], Verdict>
}

const definePlugin = definePluginFor<Hooks>()
const defineCheck = defineCheckFor<Hooks, { 'remote.ip': string }>()

describe('native test kit', () => {
  it('runs native plugins on the real kernel; every line carries its session or transaction id', async () => {
    const source = writerSource('kernel')
    const capture = new LogCapture([source])
    let sessionOf: (t: never) => never = (t) => t
    const background = createScopedLogger({ sinks: [jsonSink((l) => source.write(`${l}\n`))] }, { origin: 'bg' })
    const kit = createTestKernel<Hooks>({
      hooks: {
        helo: { kind: 'decide', context: sessionContext },
        mail: { kind: 'decide', context: transactionContext((t) => sessionOf(t as never)) },
      } satisfies HookTable<Hooks>,
      plugins: [
        definePlugin({
          name: 'greeter',
          setup() {},
          hooks: {
            helo: async (ctx, host) => {
              ctx.log.info(`helo ${host}`)
              await new Promise((r) => setTimeout(r, 1))
              background.info('from a callback with no context')
              ctx.results.add({ err: 'recorded error' })
            },
          },
        }),
        definePlugin({
          name: 'crash',
          on_error: 'continue',
          hooks: {
            mail: () => {
              throw new Error('boom\nsecond line')
            },
          },
        }),
        defineCheck({
          name: 'ipcheck',
          phase: 'mail',
          needs: ['remote.ip'],
          defaults: { 'listed=true': 'reject 554 5.7.1 listed' },
          run: async (ctx, { ip }) => {
            const answer = await ctx.dns.resolve(ip, 'A')
            return { listed: answer.records.length > 0 }
          },
        }),
      ],
      services: [
        {
          ref: dnsServiceRef,
          impl: { resolve: async () => ({ records: ['127.0.0.2'], authenticated: false, ttl: 1, nxdomain: false }) },
        },
      ],
      onLine: (l) => source.write(l),
    })
    sessionOf = kit.sessionOf as never
    background.info('boot line')
    const session = kit.session({ helo: 'client.test' })
    capture.sessionStart(session.id)
    await kit.kernel.decide('helo', session, 'client.test')
    const txn = kit.transaction(session)
    capture.txnStart(session.id, 1)
    const out = await kit.kernel.decide('mail', txn, 'a@b.test')
    assert.deepEqual(out.decision, reject(554, '5.7.1', 'listed'))
    assert.equal(txn.results.get('ipcheck')?.listed, true)
    capture.txnEnd(session.id, 1)
    capture.sessionEnd(session.id)
    capture.stop()
    assert.equal(capture.lines.length, 5, capture.lines.join('\n'))
    assertLogIds(capture)
    assert.ok(kit.lines.length > 0)
  })

  it('wraps bare definitions and full bindings', () => {
    const kit = createTestKernel<Hooks>({
      hooks: {
        helo: { kind: 'decide', context: sessionContext },
        mail: { kind: 'decide', context: sessionContext as never },
      },
      plugins: [
        {
          definition: definePlugin({ name: 'a', hooks: { helo: () => reject(550, '5.7.1', 'no') } }),
          config: { x: 1 },
          rules: {},
        },
      ],
    })
    const session = kit.session({ relaying: true, ip: '198.51.100.1' })
    session.setRelaying(false)
    assert.equal(session.relaying, false)
    const out = kit.kernel.decide('helo', session, 'h')
    assert.equal((out as { decision?: { action: string } }).decision?.action, 'reject')
    const txn = kit.transaction(session, { relaying: true })
    assert.equal(txn.relaying, true)
    assert.equal(kit.transaction(session).id, `${session.id}.2`)
  })

  it('results behave as in production: a caller order, scalar has(), emit logs once', () => {
    const kit = createTestKernel<Hooks>({
      hooks: { helo: { kind: 'decide', context: sessionContext } } as never,
      plugins: [],
    })
    const session = kit.session()
    const results = kit.transaction(session).results
    results.add('p', { pass: 'a', fail: 'b', order: ['fail', 'pass'], listed: true, score: 3 })
    assert.equal(results.collate('p'), 'listed: true, score: 3, fail:b, pass:a')
    assert.equal(results.has('p', 'listed', true), true)
    assert.equal(results.has('p', 'score', 3), true)
    session.results.add('q', { msg: 'hi', emit: true })
    assert.equal(kit.lines.filter((l) => l.includes('msg:hi')).length, 1)
    assert.match(kit.lines.find((l) => l.includes('msg:hi')) as string, new RegExp(`"conn_id":"${session.id}"`))
    results.add({ name: 'r' } as never, { err: new Error('bad') })
    assert.match(kit.lines.find((l) => l.includes('r: bad')) as string, /"level":"error"/)
  })

  it('transactions edit headers and the envelope as in production, and log each change', () => {
    const kit = createTestKernel<Hooks>({
      hooks: { helo: { kind: 'decide', context: sessionContext } } as never,
      plugins: [],
    })
    const txn = kit.transaction(kit.session())
    const address = (a: string): Address => ({
      address: a,
      user: a.split('@')[0] as string,
      host: a.split('@')[1] as string,
      original: `<${a}>`,
      isNull: () => false,
      format: () => `<${a}>`,
    })
    txn.headers.add('X-Test', 'one')
    txn.headers.prepend('X-Top', 'zero')
    assert.equal(txn.headers.first('X-Test'), 'one')
    assert.equal(txn.headers.remove('X-Top'), 1)
    txn.envelope.setMailFrom(address('a@b.test'))
    txn.envelope.addRecipient(address('c@d.test'))
    txn.envelope.addRecipient(address('e@f.test'))
    txn.envelope.replaceRecipient(0, address('g@h.test'))
    txn.envelope.removeRecipient(1)
    assert.equal(txn.mailFrom?.address, 'a@b.test')
    assert.deepEqual(
      txn.rcpts.map((r) => [r.address.address, r.status, r.original?.address]),
      [['g@h.test', 'accepted', 'c@d.test']],
    )
    assert.throws(() => txn.envelope.removeRecipient(5), RangeError)
    assert.throws(() => txn.envelope.replaceRecipient(5, address('x@y.test')), RangeError)
    assert.deepEqual(
      txn.changes.entries.map((e) => [e.op, e.path]),
      [
        ['add', '/message/headers/0'],
        ['add', '/message/headers/0'],
        ['remove', '/message/headers/0'],
        ['replace', '/envelope/from'],
        ['add', '/envelope/to/0'],
        ['add', '/envelope/to/1'],
        ['replace', '/envelope/to/0'],
        ['remove', '/envelope/to/1'],
      ],
    )
    assert.deepEqual(
      txn.changes.since(6).map((e) => e.seq),
      [7, 8],
    )
  })
})
