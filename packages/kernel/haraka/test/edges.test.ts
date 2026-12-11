import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Address } from '@haraka/email-address'
import { definePlugin, reject } from 'haraka'
import { memoryQueue, type Started, start } from './support.ts'

const addr = (a: string) => new Address(`<${a}>`) as never
const seen: Record<string, unknown>[] = []

const edges = definePlugin({
  name: 'edges',
  hooks: {
    connect_init(ctx) {
      if (ctx.remote.ip === '192.0.2.1') throw new Error('init crash')
    },
    lookup_rdns: (ctx) =>
      ctx.remote.ip === '192.0.2.2'
        ? reject(554, '5.7.1', 'no rdns for you')
        : ctx.remote.ip === '192.0.2.3'
          ? 'evil)NOTE-INJECTED(x'
          : 'rdns.test',
    mail(ctx) {
      ctx.txn.headers.prepend('X-Early', 'before data')
      ctx.txn.headers.add('X-Early-2', 'also')
    },
    data_post(ctx) {
      const s = ctx.session
      const e = ctx.txn.envelope
      e.setMailFrom(addr('new@from.test'), { BODY: '8BITMIME' })
      e.addRecipient(addr('added@example.com'))
      e.replaceRecipient(0, addr('replaced@example.com'))
      e.removeRecipient(1)
      assert.throws(() => e.replaceRecipient(9, addr('x@y.test')), RangeError)
      assert.throws(() => e.removeRecipient(9), RangeError)
      s.setRelaying(false)
      seen.push({
        rcpts: ctx.txn.rcpts.map((r) => [r.address.address, r.status, r.original?.address ?? null]),
        from: ctx.txn.mailFrom?.address,
        params: ctx.txn.mailParams,
        changes: ctx.txn.changes.entries.map((c) => `${c.op} ${c.path}`),
        since: ctx.txn.changes.since(ctx.txn.changes.entries.length - 1).length,
        relaying: ctx.txn.relaying,
        private: s.remote.isPrivate,
        local: s.remote.isLocal,
        hello: s.hello?.host,
        caps: s.capabilities.length,
        count: s.transactionCount,
        errors: s.errors,
        early: ctx.txn.headers.first('X-Early'),
        results: typeof ctx.txn.results.add,
        sresults: typeof s.results.add,
      })
      if (ctx.txn.headers.first('X-Discard') === 'yes') return { action: 'discard' }
      return undefined
    },
  },
})

describe('session edges through inject()', () => {
  let s: Started
  const failing = memoryQueue()
  before(async () => {
    failing.enqueue = async () => {
      throw new Error('disk full')
    }
    s = await start({ smtp: { main: { max_received: 2 } }, plugins: ['edges'] }, { plugins: [edges], queue: failing })
  })
  after(() => s.stop())

  const talk = async (ip: string, lines: string[]) => {
    const c = s.server.inject('mx', { ip, port: 1 })
    const out = [(await c.read()).toString()]
    for (const l of lines) {
      c.write(`${l}\r\n`)
      out.push((await c.read()).toString())
    }
    await c.end()
    return out
  }

  it('connect_init crash closes with 421; lookup_rdns refusal answers 503 until QUIT', async () => {
    assert.match((await talk('192.0.2.1', []))[0] as string, /^421 Temporary failure/)
    const out = await talk('192.0.2.2', ['EHLO x', 'QUIT'])
    assert.match(out[0] as string, /^554 no rdns for you/)
    assert.match(out[1] as string, /^503 no rdns for you/)
    assert.match(out[2] as string, /^221 /)
  })

  // v3 #3717: the name reaches the Received field, where `)` would close its comment
  it('an rDNS name that is not a host name is Unknown', async () => {
    assert.match((await talk('192.0.2.3', ['HELO x']))[1] as string, /^250 \S+ Hello Unknown \[192\.0\.2\.3\]/)
    // v3 #3725: at info
    assert.ok(
      s.log.records.some((r) => r.level === 'info' && r.msg === 'ignoring invalid rDNS name: "evil)NOTE-INJECTED(x"'),
    )
  })

  it('envelope edits are logged, headers added before DATA land on top, discard answers 250', async () => {
    // private but on no interface: GitHub runners use 10.1.x.x addresses, and v3's is_local_ip counts the host's own
    const out = await talk('10.254.254.254', [
      'EHLO x',
      'MAIL FROM:<a@b.test>',
      'RCPT TO:<one@example.com>',
      'RCPT TO:<two@example.com>',
      'DATA',
      'X-Discard: yes\r\n\r\nbody\r\n.',
    ])
    assert.match(out[6] as string, /^250 2\.0\.0 Message Queued/)
    const got = seen.at(-1) as Record<string, unknown>
    assert.deepEqual(got.rcpts, [
      ['replaced@example.com', 'accepted', 'one@example.com'],
      ['added@example.com', 'accepted', null],
    ])
    assert.equal(got.from, 'new@from.test')
    assert.deepEqual(got.params, { BODY: '8BITMIME' })
    assert.ok((got.changes as string[]).includes('replace /envelope/from'))
    assert.ok((got.changes as string[]).includes('remove /envelope/to/1'))
    assert.equal(got.since, 1)
    assert.equal(got.private, true)
    assert.equal(got.local, false)
    assert.equal(got.hello, 'x')
    assert.equal(got.count, 1)
    assert.equal(got.early, 'before data')
    assert.equal(got.relaying, false)
  })

  it('bad addresses, mail loops and a failing queue store', async () => {
    const out = await talk('127.0.0.1', [
      'EHLO x',
      'MAIL FROM:<a@@b>',
      'MAIL FROM:<a@b.test>',
      'RCPT TO:<x@@y>',
      'RCPT TO:<x@example.com>',
      'DATA',
      'Received: 1\r\nReceived: 2\r\nReceived: 3\r\n\r\nb\r\n.',
      'MAIL FROM:<a@b.test>',
      'RCPT TO:<x@example.com>',
      'DATA',
      'Subject: x\r\n\r\nb\r\n.',
      'XCLIENT ADDR=192.0.2.9',
    ])
    assert.match(out[2] as string, /^501 5\.1\.7 Invalid MAIL FROM address/)
    assert.match(out[4] as string, /^501 5\.1\.3 Invalid RCPT TO address/)
    assert.match(out[7] as string, /^550 5\.4\.6 Too many received headers/)
    assert.match(out[11] as string, /^451 4\.3\.0 Queuing failed/)
    assert.match(out[12] as string, /^500 5\.5\.1 Unrecognized command/)
    assert.ok(s.log.records.some((r) => /queue failed: disk full/.test(r.msg)))
  })
})
