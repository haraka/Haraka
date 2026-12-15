import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { definePlugin } from 'haraka'
import { waitFor } from '@haraka/testing'
import { Client, memoryQueue, type Started, start } from './support.ts'

/** A content check slower than the client: it is still running when the client goes away. */
const slowCheck = (entered: () => void) =>
  definePlugin({
    name: 'slow_check',
    hooks: {
      data_post: (ctx) =>
        new Promise<undefined>((resolve) => {
          entered()
          ctx.signal.addEventListener('abort', () => setTimeout(() => resolve(undefined), 20))
        }),
    },
  })

/** RFC 5321 §6.1: responsibility passes with the 250 reply, so a client gone before it has delivered nothing. */
describe('a client that disconnects before the end-of-data reply', () => {
  const servers: Started[] = []
  after(() => Promise.all(servers.map((s) => s.stop())))

  const dropAfterData = async (s: Started, entered: Promise<void>) => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.match(await c.send('RCPT TO:<x@example.com>'), /^250 /)
    assert.match(await c.send('DATA'), /^354/)
    c.write('Subject: s\r\n\r\nbody\r\n.\r\n')
    await entered
    c.socket.destroy()
    await waitFor(() => /disconnect ip=/.test(s.log.text()), 'the session to end')
    // the check's late answer and whatever the session does after it
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  it('does not queue the message through a queue plugin', async () => {
    const taken: string[] = []
    const queuePlugin = definePlugin({
      name: 'queued',
      hooks: {
        queue: (ctx) => {
          taken.push(ctx.txn.id)
          return { id: 'Q1' }
        },
      },
    })
    const { promise: entered, resolve } = Promise.withResolvers<void>()
    const s = await start({ plugins: ['slow_check', 'queued'] }, { plugins: [slowCheck(resolve), queuePlugin] })
    servers.push(s)
    await dropAfterData(s, entered)
    assert.deepEqual(taken, [])
    assert.doesNotMatch(s.log.text(), /protocol handler failed/)
  })

  it('does not enqueue the message on the core queue', async () => {
    const queue = memoryQueue()
    const { promise: entered, resolve } = Promise.withResolvers<void>()
    const s = await start({ plugins: ['slow_check'] }, { plugins: [slowCheck(resolve)], queue })
    servers.push(s)
    await dropAfterData(s, entered)
    assert.equal(queue.items.size, 0)
    assert.doesNotMatch(s.log.text(), /protocol handler failed/)
  })
  it('does not fall through to the core queue when the disconnect cut a queue plugin short', async () => {
    const queue = memoryQueue()
    const { promise: entered, resolve } = Promise.withResolvers<void>()
    const hangingQueue = definePlugin({
      name: 'hanging_queue',
      hooks: {
        queue: () =>
          new Promise<undefined>(() => {
            resolve()
          }),
      },
    })
    const s = await start({ plugins: ['hanging_queue'] }, { plugins: [hangingQueue], queue })
    servers.push(s)
    await dropAfterData(s, entered)
    assert.equal(queue.items.size, 0)
  })

  it('does not enqueue relayed mail when the client left during pre_send_trans_email', async () => {
    const queue = memoryQueue()
    const { promise: entered, resolve } = Promise.withResolvers<void>()
    const relaying = definePlugin({
      name: 'relaying',
      hooks: {
        mail: (ctx) => void ctx.session.setRelaying(true),
        pre_send_trans_email: () =>
          new Promise<undefined>((done) => {
            resolve()
            setTimeout(() => done(undefined), 100)
          }),
      },
    })
    const s = await start({ plugins: ['relaying'] }, { plugins: [relaying], queue })
    servers.push(s)
    await dropAfterData(s, entered)
    assert.equal(queue.items.size, 0)
  })
  it('ends a transaction the disconnect already ended without failing', async () => {
    const { promise: entered, resolve } = Promise.withResolvers<void>()
    const tooBig = definePlugin({
      name: 'too_big',
      hooks: {
        max_data_exceeded: () =>
          new Promise<undefined>(() => {
            resolve()
          }),
      },
    })
    const s = await start(
      { smtp: { main: { max_message_bytes: 10 } }, plugins: ['too_big'] },
      { plugins: [tooBig], queue: memoryQueue() },
    )
    servers.push(s)
    await dropAfterData(s, entered)
    assert.doesNotMatch(s.log.text(), /protocol handler failed/)
  })
})
