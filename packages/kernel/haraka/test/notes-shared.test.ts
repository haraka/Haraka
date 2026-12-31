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

const V3_PLUGIN = `
exports.hook_connect = function (next, connection) {
  server.notes.v3_saw_session = connection.notes.native_session
  server.notes.v3_saw_dot = connection.notes.get('native.dot')
  connection.notes.v3_session = 'from-v3'
  next()
}
exports.hook_mail = function (next, connection) {
  server.notes.v3_saw_txn = connection.transaction.notes.native_txn
  connection.transaction.notes.v3_txn = 'from-v3'
  next()
}
`

interface Seen {
  session: unknown
  sessionDot: unknown
  txnAtMail: unknown
  txnV3: unknown
  sessionKeys: string[]
  txnKeys: string[]
}

describe('ctx.session.notes.x and ctx.txn.notes.x share the v3 store', () => {
  let root: string
  let server: Server
  let port: number
  const notes = registry.server.notes as Record<string, any>
  const seen: Seen[] = []

  before(async () => {
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'notes-shared-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(path.join(root, 'plugins', 'v3_notes.js'), V3_PLUGIN)
    const config = {
      services: 'smtp\n',
      plugins: 'native_first\nv3_notes\nnative_last\n',
      'smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'http.ini': '[main]\nenabled=false\n',
    }
    for (const [f, text] of Object.entries(config)) fs.writeFileSync(path.join(root, 'config', f), text)
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    const first = definePlugin({
      name: 'native_first',
      hooks: {
        connect: (ctx) => {
          notes.atConnect = (notes.atConnect ?? []).concat([ctx.session.notes.v3_session])
          ctx.session.notes.native_session = 'from-native'
          ctx.session.notes.set('native.dot', 'deep')
        },
        mail: (ctx) => {
          notes.txnAtMail = (notes.txnAtMail ?? []).concat([ctx.txn.notes.v3_txn])
          ctx.txn.notes.native_txn = 'from-native'
        },
      },
    })
    const last = definePlugin({
      name: 'native_last',
      hooks: {
        queue: (ctx) => {
          seen.push({
            session: ctx.session.notes.v3_session,
            sessionDot: ctx.session.notes.get('native.dot'),
            txnAtMail: notes.v3_saw_txn,
            txnV3: ctx.txn.notes.v3_txn,
            sessionKeys: Object.keys(ctx.session.notes),
            txnKeys: Object.keys(ctx.txn.notes),
          })
          return { id: 'test' }
        },
      },
    })
    server = await createServer({
      config: { dir: path.join(root, 'config') },
      plugins: [first, last],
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

  it('a native note reaches a v3 plugin and a v3 note reaches a native plugin, per scope', async () => {
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO c.test')
    for (const n of [1, 2]) {
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RCPT TO:<x@example.com>')
      await c.send('DATA')
      c.write(`Subject: m${n}\r\n\r\nbody\r\n.\r\n`)
      await c.read()
      await waitFor(() => seen.length === n, `message ${n}`)
    }
    c.close()
    assert.deepEqual(notes.atConnect, [undefined])
    assert.equal(notes.v3_saw_session, 'from-native')
    assert.equal(notes.v3_saw_dot, 'deep')
    assert.equal(notes.v3_saw_txn, 'from-native')
    for (const s of seen) {
      assert.equal(s.session, 'from-v3')
      assert.equal(s.sessionDot, 'deep')
      assert.equal(s.txnV3, 'from-v3')
      assert.deepEqual(s.sessionKeys.filter((k) => /^(native|v3)/.test(k)).sort(), [
        'native',
        'native_session',
        'v3_session',
      ])
      assert.deepEqual(s.txnKeys.filter((k) => /^(native|v3)/.test(k)).sort(), ['native_txn', 'v3_txn'])
    }
    // the second transaction starts with none of the first one's notes
    assert.deepEqual(notes.txnAtMail, [undefined, undefined])
  })

  it('a session note is gone in the next session', async () => {
    const c = await Client.connect(port)
    await c.read()
    c.close()
    assert.deepEqual(notes.atConnect, [undefined, undefined])
  })
})
