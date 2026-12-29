
import { it } from 'node:test'
import { createLogger, jsonSink } from '#core'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { ConnectionPool, SmtpTransport, socketDialer } from '../../src/outbound/index.ts'
import { enqueue } from './support/harness.ts'
import { startTestMx } from '../../../suite/test/idn/support/mx.ts'

const log = createLogger({ sinks: [jsonSink(() => {})], level: 'debug' }, { scope: 'worker:0' })
it('scratch', async () => {
  for (const utf8 of [false, true]) for (const [from, to] of [['a@xn--bcher-kva.example','x@xn--bcher-kva.example'],['a@bücher.example','x@xn--bcher-kva.example'],['a@xn--bcher-kva.example','x@bücher.example'],['a@xn--bcher-kva.example','jörg@xn--bcher-kva.example'],['a@xn--bcher-kva.example','jörg@bücher.example']]) {
    const mx = await startTestMx({ smtputf8: utf8 })
    const pool = new ConnectionPool({ maxMessages: 10, idleMs: 2000, maxIdlePerKey: 2 })
    const t = new SmtpTransport({ name: 'smtp', mode: 'smtp', helo: 'out.test', dns: zoneResolver({}), pool, localMxOk: true,
      timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 1000 },
      dialer: (target, handler, l, signal) => socketDialer({ ...target, port: mx.port }, handler, l, signal) })
    const store = memoryQueue()
    const [q] = await enqueue(store, { from, to: [to] })
    const r = await t.deliver(q as never, [{ exchange: '127.0.0.1', priority: 10, port: 25, lmtp: false, fromDns: false }], { mode: 'none', requireTls: false, source: 't', fallbackToCleartext: true } as never, await store.body((q as any).id), log)
    console.log(`peer utf8=${utf8} ${from} -> ${to}`, r.results.map((x) => `${x.outcome} ${x.reply.code} ${x.reply.lines}`), mx.commands.filter((c) => /^(MAIL|RCPT)/.test(c)))
    await pool.close(); await mx.close(); await store.close()
  }
})
