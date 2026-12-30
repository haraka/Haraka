// biome-ignore-all lint/suspicious/noExplicitAny: v3 plugin notes are untyped
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { registry } from '#v3'
import { waitFor } from '@haraka/testing'
import { definePlugin } from 'haraka'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { Client, memoryQueue, recordSink } from './support.ts'

/**
 * haraka/Haraka#3858: a v3 plugin reads `connection.transaction` in `queue_ok` and `reset_transaction`, also after an
 * async step. v3 held the next command until both hooks had run, `queue_ok` first.
 */
const PLUGINS: Record<string, string> = {
  'txn_probe.js': `
const reads = (connection, done) => {
  const at = { sync: connection.transaction?.uuid ?? null }
  setImmediate(() => {
    at.macrotask = connection.transaction?.uuid ?? null
    setTimeout(() => {
      at.late = connection.transaction?.uuid ?? null
      done(at)
    }, 5)
  })
  return at
}
const events = () => (server.notes.events ??= [])
exports.hook_mail = function (next, connection) {
  events().push({ hook: 'mail', sync: connection.transaction?.uuid ?? null })
  next()
}
exports.hook_queue = function (next, connection) {
  events().push({ hook: 'queue', sync: connection.transaction.uuid })
  const subject = connection.transaction.header.get('Subject')
  if (/reject/.test(subject)) return next(DENY, 'rejected by probe')
  next(OK, 'queued by probe')
}
for (const hook of ['queue_ok', 'reset_transaction']) {
  exports['hook_' + hook] = function (next, connection) {
    const event = { hook, start: true, sync: connection.transaction?.uuid ?? null }
    events().push(event)
    reads(connection, (at) => {
      events().push({ hook, ...at })
      next()
    })
  }
}
`,
  'known_like.js': `
exports.hook_queue_ok = function (next, connection) {
  setTimeout(() => {
    const txn = connection.transaction
    const domains = txn ? txn.rcpt_to.map((r) => r.host) : []
    server.notes.known = (server.notes.known || []).concat({ domains, uuid: txn?.uuid ?? null })
    next()
  }, 5)
}
`,
  'hang_hooks.js': `
exports.register = function () { this.timeout = 0.3 }
for (const hook of ['queue_ok', 'reset_transaction']) {
  exports['hook_' + hook] = function (next) {
    if (server.notes.hang !== hook) return next()
  }
}
`,
}

interface Event {
  hook: string
  start?: true
  sync: string | null
  macrotask?: string | null
  late?: string | null
}

describe('v3 plugins see their own transaction in queue_ok and reset_transaction (#3858)', () => {
  let root: string
  let server: Server
  let port: number
  const notes = registry.server.notes as Record<string, any>
  const native: { hook: string; txn: string; session: string | null; late: string | null }[] = []

  before(async () => {
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'txnhooks-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    for (const [f, src] of Object.entries(PLUGINS)) fs.writeFileSync(path.join(root, 'plugins', f), src)
    const config = {
      services: 'smtp\n',
      plugins: 'txn_probe\nknown_like\nhang_hooks\nnative_observer\n',
      'smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'http.ini': '[main]\nenabled=false\n',
    }
    for (const [f, text] of Object.entries(config)) fs.writeFileSync(path.join(root, 'config', f), text)
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    const observer = definePlugin({
      name: 'native_observer',
      hooks: {
        queue_ok: async (ctx, receipt) => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          native.push({
            hook: 'queue_ok',
            txn: ctx.txn.id,
            session: ctx.session?.transaction?.id ?? null,
            late: receipt.id,
          })
        },
      },
    })
    server = await createServer({
      config: { dir: path.join(root, 'config') },
      plugins: [observer],
      queue: memoryQueue(),
      log: { sinks: [recordSink()] },
    })
    port = (await server.listen())[0]?.info.port as number
  })
  after(async () => {
    await server?.close()
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
    for (const k of Object.keys(notes)) delete notes[k]
    fs.rmSync(root, { recursive: true, force: true })
  })

  const message = (subject: string, rcpt = 'x@example.com') =>
    `MAIL FROM:<a@b.test>\r\nRCPT TO:<${rcpt}>\r\nDATA\r\nSubject: ${subject}\r\n\r\nbody\r\n.\r\n`

  /**
   * Writes each message as soon as the server has run its `queue` hook, without waiting for any reply: the client
   * pipelines the next MAIL while the hooks of the one before it still run. Returns every reply.
   */
  async function pipelined(c: Client, messages: readonly string[], repliesEach = 4): Promise<string[]> {
    const replies = Array.from({ length: messages.length * repliesEach }, () => c.read())
    for (const [i, wire] of messages.entries()) {
      c.write(wire)
      await waitFor(() => (notes.events as Event[])?.filter((e) => e.hook === 'queue').length === i + 1, 'queue hook')
    }
    return Promise.all(replies)
  }

  const reset = () => {
    for (const k of Object.keys(notes)) delete notes[k]
    native.length = 0
  }

  const hooksOf = (hook: string, phase: 'start' | 'end'): Event[] =>
    (notes.events as Event[]).filter((e) => e.hook === hook && (phase === 'start') === (e.start === true))

  it('five pipelined messages: both hooks see their own transaction, queue_ok first, next MAIL waits', async () => {
    reset()
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    const replies = await pipelined(
      c,
      Array.from({ length: 5 }, (_, i) => message(`m${i + 1}`)),
    )
    assert.equal(replies.filter((r) => /^250 2\.0\.0 queued by probe/.test(r)).length, 5, replies.join('\n'))
    await waitFor(() => hooksOf('reset_transaction', 'end').length === 5, 'five reset_transaction hooks')
    const events = notes.events as Event[]
    const uuids = hooksOf('queue_ok', 'end').map((e) => e.sync)
    assert.equal(new Set(uuids).size, 5)
    for (const [i, uuid] of uuids.entries()) assert.match(uuid as string, new RegExp(`\\.${i + 1}$`))
    for (const [i, uuid] of uuids.entries()) {
      for (const hook of ['queue_ok', 'reset_transaction']) {
        const [end] = hooksOf(hook, 'end').slice(i, i + 1)
        assert.deepEqual(
          [end?.sync, end?.macrotask, end?.late],
          [uuid, uuid, uuid],
          `${hook} of message ${i + 1}: synchronously, after a macrotask, after 5 ms`,
        )
      }
    }
    // the whole order: each message's hooks end before the next MAIL
    const order = events.filter((e) => e.start !== true).map((e) => e.hook)
    assert.deepEqual(order, Array.from({ length: 5 }, () => ['mail', 'queue', 'queue_ok', 'reset_transaction']).flat())
    assert.deepEqual(
      (notes.known as { domains: string[]; uuid: string }[]).map((k) => [k.domains, k.uuid]),
      uuids.map((uuid) => [['example.com'], uuid]),
      'a plugin that saves the recipient domains in queue_ok',
    )
    await waitFor(() => native.length === 5, 'the native observer')
    assert.deepEqual(
      native.map((n) => [n.txn, n.session]),
      uuids.map((uuid) => [uuid, uuid]),
    )
    c.close()
  })

  it('a message rejected after DATA: reset_transaction sees it', async () => {
    reset()
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    const replies = await pipelined(c, [message('reject 1'), message('reject 2')])
    assert.equal(replies.filter((r) => /^550 5\.7\.1 rejected by probe/.test(r)).length, 2, replies.join('\n'))
    await waitFor(() => hooksOf('reset_transaction', 'end').length === 2, 'two reset_transaction hooks')
    assert.deepEqual(hooksOf('queue_ok', 'end'), [])
    const ends = hooksOf('reset_transaction', 'end')
    assert.match(ends[0]?.sync as string, /\.1$/)
    assert.match(ends[1]?.sync as string, /\.2$/)
    for (const e of ends) assert.deepEqual([e.macrotask, e.late], [e.sync, e.sync])
    c.close()
  })

  it('RSET with an open transaction: reset_transaction sees it', async () => {
    reset()
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    const wire = 'MAIL FROM:<a@b.test>\r\nRCPT TO:<x@example.com>\r\nRSET\r\nMAIL FROM:<a@b.test>\r\nRSET\r\n'
    const all = Promise.all(Array.from({ length: 5 }, () => c.read()))
    c.write(wire)
    const replies = await all
    assert.ok(
      replies.every((r) => /^250 /.test(r)),
      replies.join('\n'),
    )
    await waitFor(() => hooksOf('reset_transaction', 'end').length === 2, 'two reset_transaction hooks')
    const ends = hooksOf('reset_transaction', 'end')
    assert.match(ends[0]?.sync as string, /\.1$/)
    assert.match(ends[1]?.sync as string, /\.2$/)
    for (const e of ends) assert.deepEqual([e.macrotask, e.late], [e.sync, e.sync])
    assert.deepEqual(
      (notes.events as Event[]).filter((e) => e.start !== true).map((e) => e.hook),
      ['mail', 'reset_transaction', 'mail', 'reset_transaction'],
    )
    c.close()
  })

  it('a plugin that never calls next() holds the session no longer than its timeout', async () => {
    for (const hook of ['queue_ok', 'reset_transaction']) {
      reset()
      const c = await Client.connect(port)
      await c.read()
      await c.send('EHLO c.test')
      const started = Date.now()
      notes.hang = hook
      const replies = await pipelined(c, [message('held'), message('after')])
      const took = Date.now() - started
      assert.equal(replies.filter((r) => /^250 2\.0\.0 queued by probe/.test(r)).length, 2, replies.join('\n'))
      assert.ok(took < 5_000, `${hook}: ${took} ms`)
      await waitFor(() => hooksOf('reset_transaction', 'end').length === 2, 'two reset_transaction hooks')
      const ends = hooksOf('reset_transaction', 'end')
      assert.match(ends[1]?.sync as string, /\.2$/)
      assert.deepEqual([ends[1]?.macrotask, ends[1]?.late], [ends[1]?.sync, ends[1]?.sync])
      c.close()
    }
  })
})
