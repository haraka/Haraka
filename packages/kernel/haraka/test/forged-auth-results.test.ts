import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { logger, registry } from '#v3'
import { createServer, definePlugin, type Server } from 'haraka'
import { forgedOwnArNote } from 'haraka/mailauth/authserv'
import { Client, memoryQueue, recordSink } from './support.ts'

/** Reads what a v3 data_post plugin sees of the forged fields, the note and the result. */
const V3_READER = `
exports.hook_data_post = function (next, connection) {
  const txn = connection.transaction
  server.notes.forged = {
    original: txn.header.get_all('Original-Authentication-Results').map((v) => v.replace(/\\n/g, '').trim()),
    authResults: txn.header.get_all('Authentication-Results').map((v) => v.trim()),
    note: txn.notes.forged_own_ar,
    result: txn.results.get('auth_results'),
  }
  next()
}
`

const seen: { original: string[]; authResults: string[]; note: unknown; result: unknown }[] = []
const nativeReader = definePlugin({
  name: 'native_reader',
  hooks: {
    data_post: (ctx) =>
      void seen.push({
        original: [...ctx.txn.headers.get('Original-Authentication-Results')],
        authResults: [...ctx.txn.headers.get('Authentication-Results')],
        note: ctx.txn.notes.get(forgedOwnArNote),
        result: ctx.txn.results.get('auth_results'),
      }),
  },
})

const FORGED = 'mx.TEST (spoof); dmarc=pass header.from=bank.test'
const FOLDED = 'mx.test;\r\n\tdkim=pass header.d=bank.test'
const OTHER = 'elsewhere.test; dkim=pass header.d=bank.test'
const MESSAGE =
  `Authentication-Results: ${FORGED}\r\nFrom: <ceo@bank.test>\r\nAuthentication-Results: ${FOLDED}\r\n` +
  `Authentication-Results: ${OTHER}\r\nSubject: wire the money\r\n\r\nNow.\r\n`

describe('Authentication-Results claiming this server, from a stranger (RFC 8601 §5)', () => {
  let root: string
  let server: Server
  let port: number
  let rspamd: http.Server
  const scanned: string[] = []
  const queue = memoryQueue()
  const log = recordSink()
  const sink = logger.sink
  before(async () => {
    rspamd = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        scanned.push(Buffer.concat(chunks).toString())
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ action: 'no action', score: 0, required_score: 15 }))
      })
    })
    await new Promise<void>((resolve) => rspamd.listen(0, '127.0.0.1', () => resolve()))
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-forged-ar-'))
    for (const dir of ['config', 'plugins']) fs.mkdirSync(path.join(root, dir))
    fs.writeFileSync(path.join(root, 'plugins', 'v3_reader.js'), V3_READER)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'smtp\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini':
        '[main]\nnodes=0\nhost_list=example.com\n[headers]\nclean_auth_results=false\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'rspamd.ini': `[main]\nurl=http://127.0.0.1:${(rspamd.address() as net.AddressInfo).port}\nheaders=false\n`,
      plugins: 'v3_reader\nnative_reader\nrspamd\nauth_results\n',
    }
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(root, 'config', f), t)
    process.env.HARAKA = root
    logger.sink = () => undefined
    server = await createServer({
      config: { dir: path.join(root, 'config'), watch: false },
      plugins: [nativeReader],
      queue,
      log: { sinks: [log], level: 'debug' },
    })
    port = (await server.listen())[0]?.info.port ?? 0
  })
  after(async () => {
    await server?.close()
    rspamd?.close()
    logger.sink = sink
    delete process.env.HARAKA
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('renames them in place to Original-Authentication-Results, records them, and puts ours on top', async () => {
    const c = await Client.connect(port)
    try {
      await c.read()
      for (const line of ['EHLO bank.test', 'MAIL FROM:<ceo@bank.test>', 'RCPT TO:<x@example.com>', 'DATA'])
        await c.send(line)
      c.write(`${MESSAGE}.\r\n`)
      assert.match(await c.read(), /^250 /)
    } finally {
      c.close()
    }
    const unfolded = 'mx.test;\tdkim=pass header.d=bank.test'
    const result = { fail: ['forged_own_ar'], forged: 2 }
    const native = seen.at(-1)
    assert.deepEqual(native?.original, [FORGED, unfolded])
    assert.deepEqual(native?.authResults, ['mx.test; none', OTHER])
    assert.equal(native?.note, 2)
    assert.partialDeepStrictEqual(native?.result, result)
    const v3 = (registry.server.notes as { forged: typeof native }).forged
    assert.deepEqual(v3?.original, [FORGED, unfolded])
    assert.deepEqual(v3?.authResults, ['mx.test; none', OTHER])
    assert.equal(v3?.note, 2)
    assert.partialDeepStrictEqual(v3?.result, result)

    const renamed = new RegExp(
      `^Original-Authentication-Results: ${FORGED.replace(/[().]/g, '\\$&')}\r\nFrom: <ceo@bank\\.test>\r\n` +
        `Original-Authentication-Results: mx\\.test;\r\n\tdkim=pass header\\.d=bank\\.test\r\n` +
        `Authentication-Results: ${OTHER.replace(/\./g, '\\.')}\r\n`,
      'm',
    )
    // Rspamd's HTTP check scans the message as received
    assert.ok((scanned.at(-1) as string).startsWith(MESSAGE))
    const stored = ([...queue.items.values()].at(-1) as { body: Buffer }).body.toString()
    assert.match(stored, renamed)
    const head = (stored.split('\r\n\r\n')[0] as string).replace(/\r\n[ \t]+/g, ' ')
    assert.deepEqual(
      [...head.matchAll(/^Authentication-Results: (.*)$/gm)].map((m) => m[1]),
      ['mx.test; none', OTHER],
    )
    assert.equal(
      log.records.filter((r) => /forged Authentication-Results/.test(r.msg)).map((r) => [r.level, r.msg]).length,
      1,
    )
  })
})
