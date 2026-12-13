import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { Client, recordSink } from '../support.ts'

/** The shipped v3 queue plugins decline cleanly (haraka/Haraka#3747, #3750): one answer, never a hang or a double one. */
let root: string
const cfg = () => path.join(root, 'config')

async function serve(plugins: string[], files: Record<string, string> = {}) {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugins.join('\n')}\n`)
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), text)
  const log = recordSink()
  const server: Server = await createServer({
    config: { dir: cfg(), watch: false },
    log: { sinks: [log], level: 'info' },
  })
  const listeners = await server.listen()
  return { port: listeners[0]?.info.port ?? 0, server, log, stop: () => server.close() }
}

async function send(port: number) {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  await c.send('MAIL FROM:<a@test.com>')
  await c.send('RCPT TO:<b@test.com>')
  await c.send('DATA')
  const body = await c.send('Subject: q\r\n\r\nqueued\r\n.\r\n')
  c.close()
  return body
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-v3-'))
  fs.mkdirSync(cfg())
  fs.writeFileSync(path.join(cfg(), 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg(), 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(
    path.join(cfg(), 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
})
after(() => fs.rmSync(root, { recursive: true, force: true }))

describe('shipped v3 queue plugins decline cleanly', () => {
  it('qmail-queue declines once, with the message free, when qmail-queue cannot be run (#3747)', async () => {
    // exists, so register() accepts it; not executable, so spawn emits 'error' and may or may not emit 'exit'
    const exec = path.join(root, 'qmail-queue')
    fs.writeFileSync(exec, 'not a program\n')
    const s = await serve(['queue/qmail-queue'], { 'qmail-queue.path': `${exec}\n` })
    try {
      const body = await send(s.port)
      assert.match(body, /^451 /)
      assert.match(s.log.text(), /Unable to run qmail-queue/)
    } finally {
      await s.stop()
    }
  })

  it('quarantine passes the message on once when its directory cannot be created (#3750)', async () => {
    const base = path.join(root, 'q')
    fs.mkdirSync(path.join(base, 'tmp'), { recursive: true })
    // a file where today's dated directory should go: mkdir fails
    const now = new Date()
    const dated = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    fs.writeFileSync(path.join(base, dated), '')
    // the queue plugins in order: one that asks for quarantine, quarantine, then one that counts how often it runs.
    // Before #3750 a failed mkdir called next() and the promise chain went on to call it again.
    const calls = path.join(root, 'after-calls')
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'plugins', 'quarantine_me.js'),
      'exports.hook_queue = function (next, connection) { connection.notes.quarantine = true; next() }\n',
    )
    fs.writeFileSync(
      path.join(root, 'plugins', 'after_quarantine.js'),
      `const fs = require('node:fs')\nexports.hook_queue = function (next) { fs.appendFileSync(${JSON.stringify(calls)}, 'x\\n'); next() }\n`,
    )
    const s = await serve(['quarantine_me', 'queue/quarantine', 'after_quarantine'], {
      'quarantine.ini': `[main]\nquarantine_path=${base}\n`,
    })
    try {
      const body = await send(s.port)
      assert.match(body, /^451 /)
      assert.equal(fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length, 1)
    } finally {
      await s.stop()
    }
  })
})
