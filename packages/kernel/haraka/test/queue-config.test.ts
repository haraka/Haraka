import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { isQueueHint, type QueueHintMessage, queueStoreRef } from '@haraka/queue'
import { waitFor } from '@haraka/testing'
import { createServer as createMta, definePlugin } from 'haraka'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { request } from '../../../../conformance/server/queue/kit.ts'
import { Client, recordSink } from './support.ts'

const http = { main: { enabled: false } }

describe('queue.ini store selection', () => {
  it('store = sqlite opens the SQLite queue in [sqlite] dir; a file queue left behind is named at start', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-sqlite-'))
    const old = path.join(dir, 'queue')
    fs.mkdirSync(old)
    fs.writeFileSync(path.join(old, 'q4_4_A.1_1_R_0_0_0_-'), '')
    const log = recordSink()
    const server = await createMta({
      config: {
        http,
        queue: { main: { store: 'sqlite', dir: old }, sqlite: { dir: path.join(dir, 'sq') } },
      },
      log: { sinks: [log], level: 'debug' },
    })
    try {
      const queue = server.services.get(queueStoreRef)
      assert.equal(queue.name, 'sqlite')
      assert.equal((await queue.stats()).items, 0)
      assert.equal(fs.existsSync(path.join(dir, 'sq', 'queue.sqlite')), true)
      assert.match(log.text(), /file queue .*queue is not empty \(1 entries\) and its mail is not delivered/)
    } finally {
      await server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('store = sqlite without haraka-suite queues and delivers a message', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-sqlite-mta-'))
    let sink: Sink | undefined
    let server: Awaited<ReturnType<typeof createMta>> | undefined
    try {
      sink = await startSink({})
      const config = path.join(dir, 'config')
      fs.mkdirSync(config)
      const files = {
        services: 'smtp\noutbound\n',
        plugins: 'relay_all\n',
        'smtp.ini': '[main]\nhost_list=local.test\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
        'http.ini': '[main]\nenabled=false\n',
        'queue.ini': `[main]\nstore=sqlite\n[sqlite]\ndir=${path.join(dir, 'sq')}\n`,
        'outbound.ini': `[main]\npoll=50ms\n[relay]\nhost=127.0.0.1\nport=${sink.port}\n[tls]\nmode=none\n`,
      }
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(config, f), text)
      const relay = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })
      server = await createMta({ config: { dir: config }, plugins: [relay], log: { sinks: [recordSink()] } })
      assert.equal(server.services.get(queueStoreRef).name, 'sqlite')
      const port = (await server.listen())[0]?.info.port as number
      const c = await Client.connect(port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<sender@src.test>')
      assert.match(await c.send('RCPT TO:<to@far.test>'), /^250 /)
      await c.send('DATA')
      c.write('Subject: via sqlite\r\n\r\nbody\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      const msg = await waitFor(() => sink?.messages[0], 'the relayed message')
      assert.deepEqual(msg.to, ['to@far.test'])
      assert.match(msg.body.toString(), /^Subject: via sqlite\r\n/m)
    } finally {
      await server?.close()
      await sink?.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("a supervised worker's SQLite queue tells the other workers of a destination with ready mail again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-sqlite-hint-'))
    const sent: unknown[] = []
    const send = process.send
    process.env.HARAKA_WORKER = '1'
    process.send = ((msg: unknown) => sent.push(msg) > 0) as typeof process.send
    const server = await createMta({
      config: { http, queue: { main: { store: 'sqlite' }, sqlite: { dir: path.join(dir, 'sq') } } },
      log: { sinks: [recordSink()] },
    }).finally(() => {
      process.send = send
      delete process.env.HARAKA_WORKER
    })
    try {
      const queue = server.services.get(queueStoreRef)
      const woke: string[] = []
      queue.onReady((d) => woke.push(d.domain))
      process.env.HARAKA_WORKER = '1'
      process.send = ((msg: unknown) => sent.push(msg) > 0) as typeof process.send
      await queue.enqueue(request({ rcpts: ['a@x.example'] }))
      const hints = sent.filter(isQueueHint)
      assert.equal(hints.length, 1)
      // the supervisor hands it to every worker: here, back to this one
      woke.length = 0
      await queue.hint?.((hints[0] as QueueHintMessage).target)
      assert.deepEqual(woke, ['x.example'])
    } finally {
      process.send = send
      delete process.env.HARAKA_WORKER
      await server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the file queue stays the default', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-fs-'))
    const log = recordSink()
    const server = await createMta({
      config: { http, queue: { main: { dir: path.join(dir, 'queue') } } },
      log: { sinks: [log], level: 'debug' },
    })
    try {
      assert.equal(server.services.get(queueStoreRef).name, 'fs')
      assert.doesNotMatch(log.text(), /is not empty/)
    } finally {
      await server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
