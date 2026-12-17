import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createTransaction, logger, registry } from '#v3'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { BINARY, deliver, MESSAGE, partAt, rawPart, treeOf } from './body-filter-support.ts'
import { recordSink } from './support.ts'

/** What each mode sets up on a v3 transaction: the plugin below and the v3 oracle run the same code. */
const SETUP = `
function setup(txn, mode) {
  if (mode === 'banner' || mode === 'all') txn.set_banner('BANNER text', '<b>BANNER</b>')
  if (mode === 'filters' || mode === 'all') {
    txn.add_body_filter('text/plain', (ct, enc, buf) => Buffer.concat([buf, Buffer.from('[plain ' + ct + ' ' + enc + ']\\n')]))
    txn.add_body_filter(/^text\\/html/, (ct, enc, buf) => Buffer.from(buf.toString().toUpperCase()))
  }
  if (mode === 'noop') txn.add_body_filter('text/', () => undefined)
  if (mode === 'throws') txn.add_body_filter('text/', () => { throw new Error('v3 filter crashed') })
}
`

const PLUGIN = `${SETUP}
exports.hook_data = function (next, connection) {
  const txn = connection.transaction
  txn.parse_body = true
  setup(txn, txn.mail_from.user)
  server.notes.attachments = []
  txn.attachment_hooks((ct, filename, body, stream) => {
    const chunks = []
    stream.on('data', (d) => chunks.push(d))
    stream.on('end', () => server.notes.attachments.push([ct.split(';')[0], filename, Buffer.concat(chunks).length]))
  })
  next()
}
exports.hook_queue = function (next, connection) {
  const txn = connection.transaction
  txn.message_stream.get_data((data) => {
    server.notes.stored = data.toString('latin1')
    server.notes.bodytext = txn.body.bodytext
    server.notes.firstText = (function first(b) { return b.bodytext || b.children.map(first).find(Boolean) || '' })(txn.body)
    next(OK, 'stored')
  })
}
`

/** v3's own output for `message` in `mode`: the v3 transaction, its haraka-email-message Body and message stream. */
async function v3Output(message: string, mode: string): Promise<string> {
  const txn = createTransaction('oracle', { headers: { max_lines: 1000 }, main: {} })
  new Function('txn', 'mode', `${SETUP}; setup(txn, mode)`)(txn, mode)
  for (const line of message.split(/(?<=\r\n)/)) txn.add_data(Buffer.from(line))
  await txn.end_data()
  return new Promise((resolve) => txn.message_stream.get_data((d: Buffer) => resolve(d.toString('latin1'))))
}

const bodyOf = (message: string) => message.slice(message.indexOf('\r\n\r\n') + 4)

describe('v3 add_body_filter and set_banner through a real session', () => {
  let root: string
  let server: Server
  const notes = () => registry.server.notes as Record<string, string>
  const sink = logger.sink
  before(async () => {
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'body-filter-'))
    for (const dir of ['config', 'plugins']) fs.mkdirSync(path.join(root, dir))
    fs.writeFileSync(path.join(root, 'plugins', 'old_filter.js'), PLUGIN)
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'old_filter\n')
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled=false\n')
    fs.writeFileSync(path.join(root, 'config', 'services'), 'smtp\n')
    fs.writeFileSync(
      path.join(root, 'config', 'smtp.ini'),
      '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    )
    process.env.HARAKA = root
    logger.sink = () => undefined
    server = await createServer({ config: { dir: path.join(root, 'config') }, log: { sinks: [recordSink()] } })
    await server.listen()
  })
  after(async () => {
    await server?.close()
    logger.sink = sink
    delete process.env.HARAKA
    fs.rmSync(root, { recursive: true, force: true })
  })

  it("changes the text parts as v3 did: banner, then each matching filter, v3's separators and encodings", async () => {
    assert.match(await deliver({ server }, MESSAGE, '192.0.2.24', 'all@sender.test'), /^250 2\.0\.0 stored/)
    const stored = Buffer.from(notes().stored as string, 'latin1')
    const oracle = Buffer.from(await v3Output(MESSAGE, 'all'), 'latin1')
    const sent = Buffer.from(MESSAGE)
    const [now, v3, before] = [await treeOf(stored), await treeOf(oracle), await treeOf(sent)]
    for (const section of ['1.1', '1.2']) assert.equal(rawPart(stored, now, section), rawPart(oracle, v3, section))
    assert.match(
      rawPart(stored, now, '1.1'),
      /^Caf=C3=A9 au lait\r\n\r\nBANNER text\r\n\[plain text\/plain; charset=3Dutf-8 utf-8\]\r\n$/,
    )
    for (const section of ['2', '3', '4.1'])
      assert.equal(rawPart(stored, now, section), rawPart(sent, before, section), `part ${section} as sent`)
    assert.equal(partAt(now, '1.2').contentType.subtype, 'html')
  })

  it('appends the banner to a single-part message, as v3, and v3 plugins read it in transaction.body', async () => {
    const message = 'Subject: one\r\nContent-Type: text/plain\r\n\r\nline one\r\nline two\r\n'
    assert.match(await deliver({ server }, message, '192.0.2.24', 'banner@sender.test'), /^250 /)
    assert.equal(bodyOf(notes().stored as string), bodyOf(await v3Output(message, 'banner')))
    assert.equal(bodyOf(notes().stored as string), 'line one\r\nline two\r\n\r\nBANNER text\r\n')
    assert.equal(notes().bodytext, 'line one\nline two\n\nBANNER text\n')
  })

  it('inserts the HTML banner before </body>', async () => {
    const html = 'Content-Type: text/html\r\n\r\n<html><body>\r\n<p>hi</p>\r\n</body></html>\r\n'
    assert.match(await deliver({ server }, html, '192.0.2.24', 'banner@sender.test'), /^250 /)
    assert.equal(bodyOf(notes().stored as string), bodyOf(await v3Output(html, 'banner')))
    assert.match(notes().stored as string, /<p>hi<\/p>\r\n<P><b>BANNER<\/b><\/P><\/body>/)
  })

  it('writes a 7bit part in a multipart as v3 did, right before its boundary', async () => {
    const message =
      'Content-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhello\r\n--b--\r\n'
    assert.match(await deliver({ server }, message, '192.0.2.24', 'filters@sender.test'), /^250 /)
    assert.equal(bodyOf(notes().stored as string), bodyOf(await v3Output(message, 'filters')))
    assert.match(notes().stored as string, /\r\nhello\r\n\[plain text\/plain UTF-8\]\r\n--b--/)
  })

  it("gives v3 plugins the parsed transaction.body and attachment_hooks' streams", async () => {
    assert.match(await deliver({ server }, MESSAGE, '192.0.2.24', 'noop@sender.test'), /^250 /)
    assert.deepEqual(notes().attachments, [
      ['application/octet-stream', 'a.bin', BINARY.length],
      ['text/plain', 'notes.txt', 'attached notes\n'.length],
    ])
    assert.equal(notes().firstText, 'Caf\u00e9 au lait\n')
  })

  it('leaves the message as received when the filters return nothing', async () => {
    assert.match(await deliver({ server }, MESSAGE, '192.0.2.24', 'noop@sender.test'), /^250 /)
    assert.equal(bodyOf(notes().stored as string), bodyOf(MESSAGE))
  })

  it('leaves a message no filter matches as received', async () => {
    const message = 'Subject: s\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\naGk=\r\n'
    assert.match(await deliver({ server }, message, '192.0.2.24', 'filters@sender.test'), /^250 /)
    assert.equal(bodyOf(notes().stored as string), 'aGk=\r\n')
  })

  it('answers a v3 filter that throws with a tempfail', async () => {
    assert.match(await deliver({ server }, MESSAGE, '192.0.2.24', 'throws@sender.test'), /^451 4\.3\.0 /)
  })
})
