import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { logger, registry } from '#v3'
import { queueStoreRef } from '#queue'
import { waitFor } from '@haraka/testing'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { Client, recordSink } from './support.ts'

const PLUGINS: Record<string, string> = {
  'old_policy.js': `
exports.register = function () {
  this.register_hook('rcpt', 'check_rcpt')
  this.register_hook('init_master', 'boot')
}
exports.boot = function (next, server) { server.notes.booted = 'yes'; next() }
exports.shutdown = function () { server.notes.shutdown_called = true }
exports.check_rcpt = function (next, connection, params) {
  const rcpt = params[0]
  connection.results.add(this, { pass: 'seen' })
  this.loginfo('checking ' + rcpt.address)
  if (rcpt.user === 'denied') return next(DENY, 'not this one')
  if (rcpt.user === 'soft') return next(DENYSOFT)
  if (rcpt.user === 'drop') return next(DENYDISCONNECT, 'dropping you')
  if (rcpt.user === 'vanish') {
    connection.transaction.rcpt_to.pop()
    return next()
  }
  if (rcpt.user === 'swap') {
    connection.transaction.rcpt_to.shift()
    connection.transaction.rcpt_to.push(rcpt)
    return next()
  }
  if (rcpt.user.startsWith('pop')) {
    connection.transaction.rcpt_to.pop()
    if (rcpt.user === 'popdeny') return next(DENY, 'refused anyway')
    if (rcpt.user === 'popsoft') return next(DENYSOFT, 'later, maybe')
    return next(DENYDISCONNECT, 'refused, bye')
  }
  if (rcpt.user === 'wipe') {
    connection.transaction.rcpt_to.length = 0
    return next(OK)
  }
  if (rcpt.host === 'example.com') return next(OK)
  next()
}
exports.hook_mail = function (next, connection, params) {
  connection.notes.mail_seen = params[0].address
  if (params[0].user === 'disc') return next(DISCONNECT)
  if (params[0].user === 'blank') return next(OK, [' ', ''])
  if (params[0].user === 'throws') throw new Error('legacy boom')
  if (params[0].user === 'fold') connection.transaction.add_header('X-Early', 'early one\\r\\n early two\\r\\n')
  next()
}
exports.hook_unrecognized_command = function (next, connection, params) {
  if (params[0].toUpperCase() === 'XBLANK') {
    connection.respond(250, ' ')
    return next(OK)
  }
  if (params[0].toUpperCase() === 'X334') {
    connection.respond(334, ' ')
    return next(OK)
  }
  if (params[0].toUpperCase() !== 'XPING') return next()
  connection.respond(250, 'PONG')
  next(OK)
}
exports.hook_data = function (next, connection) {
  connection.transaction.parse_body = true
  next()
}
exports.hook_data_post = function (next, connection) {
  const txn = connection.transaction
  txn.notes.body_text = txn.body && txn.body.bodytext
  txn.notes.children = txn.body && txn.body.children.length
  const subject = txn.header.get('Subject').trim()
  txn.add_header('X-Legacy-Subject', subject.toUpperCase())
  if (/^fold/.test(subject)) {
    txn.add_header('X-Greeting', 'Grüße aus Köln 👍')
    server.notes.fold = { subject: txn.header.get('Subject'), decoded: txn.header.get_decoded('Subject'), early: txn.header.get('X-Early'), empty_fold: txn.header.get('X-Empty-Fold'), trail: txn.header.get('X-Trail'), greeting: txn.header.get('X-Greeting'), greeting_decoded: txn.header.get_decoded('X-Greeting') }
    if (/^fold\\s+edit$/.test(subject)) {
      txn.remove_header('X-Edit-Me')
      txn.add_header('X-Edit-Me', 'edited one\\r\\n edited two\\r\\n\\tthree\\r\\n')
    }
  }
  txn.message_stream.get_data(function (data) {
    txn.notes.size_seen = data.length
    if (/reject me/.test(data.toString())) return next(DENY, 'content refused')
    next()
  })
}
exports.hook_queue = function (next, connection) {
  const txn = connection.transaction
  if (/^fold\\s+(keep|edit)$/.test(txn.header.get('Subject').trim())) {
    txn.message_stream.get_data(function (data) { server.notes.fold_data = data.toString('latin1'); next(OK, 'fold captured') })
    return
  }
  server.notes.last = { body_text: txn.notes.body_text, children: txn.notes.children, from: txn.mail_from.address, to: txn.rcpt_to.map((r) => r.address), size: txn.notes.size_seen, mail_seen: connection.notes.mail_seen, header: txn.header.get('X-Legacy-Subject').trim() }
  next(OK, 'legacy queued it')
}
`,
  'old_extras.js': `
exports.register = function () { this.timeout = 0.2 }
exports.hook_lookup_rdns = function (next) { next(OK, 'rdns.from.plugin') }
exports.hook_capabilities = function (next, connection) { connection.capabilities.push('XLEGACY'); next() }
exports.hook_queue_ok = function (next, connection, msg) { server.notes.queue_ok = msg; next() }
exports.hook_disconnect = function (next, connection) { server.notes.disconnected = connection.uuid; next() }
exports.hook_noop = function (next) { next(OK) }
exports.hook_vrfy = function () {}
exports.hook_frobnicate = function (next) { next() }
exports.hook_rset = function (next) { next(DENY) }
exports.hook_helo = function (next, connection, host) {
  if (host === 'odd.verdict') return next(1)
  if (host === 'bye.now') return connection.disconnect()
  next()
}
exports.hook_rcpt_ok = function (next, connection, rcpt) {
  if (rcpt.user === 'okdeny') return next(DENY, 'rcpt_ok says no')
  next()
}
exports.hook_unrecognized_command = function (next, connection, params) {
  if (params[0].toUpperCase() === 'XSILENT') return next(OK)
  if (params[0].toUpperCase() === 'XCB') return connection.respond(250, ['multi', 'line'], () => next(OK))
  next()
}
`,
  'node_modules/haraka-plugin-pkgtest/package.json': '{"name":"haraka-plugin-pkgtest","main":"index.js"}',
  'node_modules/haraka-plugin-pkgtest/index.js': `
exports.hook_data_post = function (next, connection) {
  connection.auth_results('pkgtest=pass')
  connection.transaction.rcpt_to.push(new (require('@haraka/email-address').Address)('<pushed@example.com>'))
  next()
}
exports.hook_queue = function (next, connection) {
  if (/quiet/.test(connection.transaction.header.get('Subject'))) return next(OK)
  next()
}
`,
  'old_send.js': `
const outbound = require('./outbound')
exports.hook_data_post = function (next, connection) {
  const txn = connection.transaction
  if (!/send three/.test(txn.header.get('Subject'))) return next()
  const done = []
  const cb = (code, msg) => {
    done.push(code + ' ' + msg)
    if (done.length === 3) { server.notes.sent = done; next() }
  }
  outbound.send_email('a@b.test', 'local@example.com', 'Subject: s1\\n\\nstring body', cb)
  outbound.send_email({ address: 'a@b.test' }, ['far@remote.test'], Buffer.from('Subject: s2\\r\\n\\r\\nbuffer body'), cb)
  outbound.send_email('a@b.test', '<far2@remote.test>', txn.message_stream, cb)
}
`,
  'old_connect.js': `
exports.hook_connect = function (next, connection) {
  if (connection.remote.ip === '127.0.0.2') return next(DENY, 'no thanks')
  next()
}
`,
}

describe('v3 plugins through the real server (legacy stage, 00 §5)', () => {
  let root: string
  let server: Server
  let port: number
  const log = recordSink()
  const sink = logger.sink
  before(async () => {
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'legacy-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    for (const [f, src] of Object.entries(PLUGINS)) {
      const at = f.startsWith('node_modules/') ? path.join(root, f) : path.join(root, 'plugins', f)
      fs.mkdirSync(path.dirname(at), { recursive: true })
      fs.writeFileSync(at, src)
    }
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'old_connect\nold_extras\npkgtest\nold_policy\nold_send\n')
    fs.writeFileSync(path.join(root, 'config', 'me'), 'legacy.test\n')
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled=false\n')
    // no outbound: the queued items stay for the test to read, not delivered (or bounced) while it looks
    fs.writeFileSync(path.join(root, 'config', 'services'), 'smtp\n')
    // every body goes through the encrypted spool: v3 plugins read it as they read one in memory
    fs.writeFileSync(path.join(root, 'config', 'connection.ini'), '[main]\nspool_after=0\n')
    fs.writeFileSync(
      path.join(root, 'config', 'smtp.ini'),
      '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    )
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    logger.sink = (line) => log.write({ time: Date.now(), level: 'info', msg: line })
    server = await createServer({ config: { dir: path.join(root, 'config') }, log: { sinks: [log], level: 'info' } })
    const listeners = await server.listen()
    port = listeners[0]?.info.port ?? 0
  })
  after(async () => {
    await server?.close()
    assert.equal((registry.server.notes as Record<string, unknown>).shutdown_called, true)
    logger.sink = sink
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('parses and buffers a spooled body of many frames for v3 plugins', async () => {
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    const text = `${'t'.repeat(77)}\r\n`.repeat(4000)
    c.write(`Subject: big\r\n\r\n${text}.\r\n`)
    assert.match(await c.read(), /^250 2\.0\.0 legacy queued it \(\S+\)$/)
    const last = (registry.server.notes as Record<string, unknown>).last as Record<string, unknown>
    assert.equal(last.header, 'BIG')
    assert.equal(last.body_text, text.replace(/\r\n/g, '\n'))
    assert.ok((last.size as number) > text.length)
    c.close()
  })

  it('a rcpt plugin that removes recipients: its refusal, else 451; the accepted ones keep the message (v3 #3704)', async () => {
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.match(await c.send('RCPT TO:<x@example.com>'), /^250 /)
    assert.match(await c.send('RCPT TO:<y@example.com>'), /^250 /)
    for (const user of ['vanish', 'swap', 'wipe']) {
      assert.equal(
        await c.send(`RCPT TO:<${user}@example.com>`),
        '451 4.3.0 Requested action aborted: local error in processing',
      )
    }
    assert.equal(await c.send('RCPT TO:<popdeny@example.com>'), '550 5.7.1 refused anyway')
    assert.equal(await c.send('RCPT TO:<popsoft@example.com>'), '450 4.7.1 later, maybe')
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    assert.match(await c.send('Subject: kept\r\n\r\nbody\r\n.'), /^250 2\.0\.0 legacy queued it \(\S+\)$/)
    const last = (registry.server.notes as Record<string, unknown>).last as Record<string, unknown>
    // pushed@ comes from the pkgtest plugin at data_post
    assert.deepEqual(last.to, ['x@example.com', 'y@example.com', 'pushed@example.com'])
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(
      await c.send('RCPT TO:<vanish@example.com>'),
      '451 4.3.0 Requested action aborted: local error in processing',
    )
    assert.match(await c.send('DATA'), /^503 /)
    assert.equal(await c.send('RCPT TO:<Postmaster>'), '250 2.1.5 <postmaster@example.com> OK')
    assert.equal(await c.send('RCPT TO:<popdisc@example.com>'), '550 5.7.1 refused, bye')
    await c.closed
  })

  it('a blank plugin message sends the bare code (RFC 5321 §4.2, v3 #3703)', async () => {
    const c = await Client.connect(port)
    let raw = ''
    c.socket.on('data', (d: string) => {
      raw += d
    })
    await c.read()
    await c.send('EHLO client.test')
    await c.send('XBLANK')
    assert.match(raw, /\r\n250\r\n$/)
    await c.send('MAIL FROM:<blank@b.test>')
    assert.match(raw, /\r\n250 2\.1\.0\r\n$/)
    await c.send('X334')
    assert.match(raw, /\r\n334 \r\n$/, 'an AUTH continuation keeps its space')
    c.close()
  })

  it('maps verdicts through the v3 reply table, keeps v3 shapes, notes and headers', async () => {
    const c = await Client.connect(port)
    assert.match(await c.read(), /^220 legacy\.test /)
    const ehlo = await c.send('EHLO client.test')
    assert.match(ehlo, /Hello rdns\.from\.plugin \[127\.0\.0\.1\]/)
    assert.match(ehlo, /250 XLEGACY$/)
    assert.equal(await c.send('NOOP'), '250 2.0.0 OK')
    assert.equal(await c.send('VRFY x'), '451 4.3.0 Temporary failure, try again later')
    assert.match(await c.send('HELO odd.verdict'), /^250 /)
    assert.equal(await c.send('XSILENT'), '500 5.5.1 Unrecognized command')
    assert.equal(await c.send('XCB'), '250-multi\n250 line')
    const ehlo2 = await c.send('EHLO client.test')
    assert.match(ehlo2, /^250-/)
    assert.equal(await c.send('MAIL FROM:<disc@b.test>'), '250 2.1.0 <disc@b.test> OK')
    assert.equal(await c.send('RSET'), '250 2.0.0 OK')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    assert.equal(await c.send('RCPT TO:<denied@example.com>'), '550 5.7.1 not this one')
    assert.equal(await c.send('RCPT TO:<soft@example.com>'), '450 4.7.1 <soft@example.com> denied')
    assert.equal(await c.send('RCPT TO:<x@nowhere.test>'), '550 5.7.1 I cannot deliver mail for <x@nowhere.test>')
    assert.equal(await c.send('RCPT TO:<x@example.com>'), '250 2.1.5 <x@example.com> OK')
    assert.equal(await c.send('RCPT TO:<okdeny@example.com>'), '550 5.7.1 rcpt_ok says no')
    assert.equal(await c.send('XPING'), '250 PONG')
    assert.equal(await c.send('DATA'), '354 go ahead, make my day')
    c.write('Subject: hi there\r\n\r\nbody\r\n.\r\n')
    const queued = await c.read()
    assert.match(queued, /^250 2\.0\.0 legacy queued it \(\S+\)$/)
    // v3 queue_ok params: the reply text, the transaction id included
    assert.equal(
      await waitFor(() => (registry.server.notes as Record<string, unknown>).queue_ok, 'queue_ok'),
      queued.slice('250 2.0.0 '.length),
    )
    const last = (registry.server.notes as Record<string, unknown>).last as Record<string, unknown>
    assert.deepEqual(last.to, ['x@example.com', 'pushed@example.com'])
    assert.equal(last.from, 'a@b.test')
    assert.equal(last.header, 'HI THERE')
    assert.match(String(last.body_text), /^body/)
    assert.equal(last.children, 0)
    assert.equal(last.mail_seen, 'a@b.test')
    assert.ok((last.size as number) > 20)
    assert.equal((registry.server.notes as Record<string, unknown>).booted, 'yes')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('Subject: s\r\n\r\nreject me\r\n.\r\n')
    assert.equal(await c.read(), '550 5.7.1 content refused')
    assert.equal(await c.send('MAIL FROM:<a@b.test> SMTPUTF8'), '250 2.1.0 <a@b.test> OK')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('Subject: quiet\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 2\.0\.0 Message Queued \(/)
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('Subject: send three\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    const sent = (registry.server.notes as Record<string, unknown>).sent as string[]
    assert.equal(sent.length, 3)
    for (const line of sent) assert.match(line, /^906 queued as /)
    const q = server.services.get(queueStoreRef)
    const classes = (await q.list({}, { limit: 50 })).items.map(
      (i) => `${i.destination.class}:${i.rcpts[0]?.address.address}`,
    )
    // no deliver service: outbound takes local mail too, where a route hook (queue/lmtp) delivers it
    for (const want of ['remote:local@example.com', 'remote:far@remote.test', 'remote:far2@remote.test'])
      assert.ok(classes.includes(want), classes.join(' '))
    assert.equal(await c.send('MAIL FROM:<throws@b.test>'), '451 4.3.0 Temporary failure, try again later')
    assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
    assert.equal(await c.send('RCPT TO:<drop@example.com>'), '550 5.7.1 dropping you')
    await c.closed
    const bye = await Client.connect(port)
    await bye.read()
    bye.write('HELO bye.now\r\n')
    await bye.closed
    const notes = registry.server.notes as Record<string, unknown>
    assert.ok('queue_ok' in notes)
    assert.match(String(await waitFor(() => notes.disconnected, 'the disconnect hook')), /^[0-9A-F-]{36}$/)
    const lines = log.records.map((r) => r.msg)
    const checking = lines.find((l) => l.includes('checking x@example.com')) ?? ''
    assert.match(checking, /^\[INFO\] \[[0-9A-F-]+\.\d+\] \[old_policy\] checking x@example\.com$/)
  })

  // v3 keeps a message's header folds as received, and a v3 plugin's own folds when it edits a header
  it('keeps header folds: what the plugin reads, and the message as written', async () => {
    const notes = registry.server.notes as Record<string, unknown>
    const send = async (subject: string) => {
      const c = await Client.connect(port)
      await c.read()
      await c.send('EHLO client.test')
      assert.equal(await c.send('MAIL FROM:<fold@b.test>'), '250 2.1.0 <fold@b.test> OK')
      await c.send('RCPT TO:<x@example.com>')
      assert.equal(await c.send('DATA'), '354 go ahead, make my day')
      c.write(`${subject}\r\nX-Edit-Me: old\r\nX-Empty-Fold:\r\n foo\r\nX-Trail: v  \r\n\r\nbody\r\n.\r\n`)
      assert.match(await c.read(), /^250 2\.0\.0 fold captured \(\S+\)$/)
      c.close()
    }
    await send('Subject: fold\r\n keep')
    assert.deepEqual(notes.fold, {
      subject: 'fold\n keep\n',
      decoded: 'fold keep',
      early: 'early one\n early two\n',
      empty_fold: 'foo\n',
      trail: 'v  \n',
      // v3 Header.add Q-encodes a non-ASCII value (libmime.encodeWords); get_decoded gives it back
      greeting: '=?UTF-8?Q?Gr=C3=BC=C3=9Fe_aus_K=C3=B6ln_=F0=9F=91=8D?=\n',
      greeting_decoded: 'Grüße aus Köln 👍',
    })
    const kept = notes.fold_data as string
    assert.ok(kept.includes('X-Greeting: =?UTF-8?Q?Gr=C3=BC=C3=9Fe_aus_K=C3=B6ln_=F0=9F=91=8D?=\r\n'), kept)
    assert.match(kept, /^Received: /)
    assert.ok(kept.includes('X-Early: early one\r\n early two\r\n'), kept)
    assert.ok(kept.includes('Subject: fold\r\n keep\r\n'), kept)
    assert.ok(kept.includes('X-Legacy-Subject: FOLD\r\n KEEP\r\n'), kept)
    assert.ok(kept.includes('X-Edit-Me: old\r\n'), kept)
    assert.ok(kept.includes('X-Empty-Fold:\r\n foo\r\n'), kept)
    assert.ok(kept.includes('X-Trail: v  \r\n'), kept)
    assert.ok(kept.endsWith('\r\n\r\nbody\r\n'), kept)
    await send('Subject: fold edit')
    const edited = notes.fold_data as string
    assert.ok(edited.includes('X-Edit-Me: edited one\r\n edited two\r\n\tthree\r\n'), edited)
    assert.ok(!edited.includes('X-Edit-Me: old'), edited)
    assert.ok(edited.includes('Subject: fold edit\r\n'), edited)
  })
})

describe('v3 plugin layouts: plugins/<name>/package.json and a node_modules above the root', () => {
  it("loads a package in plugins/ by its main, before a built-in of that name, and Node's resolution", async () => {
    const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
    fs.mkdirSync(work, { recursive: true })
    const top = fs.mkdtempSync(path.join(work, 'layout-'))
    const root = path.join(top, 'app')
    const files: Record<string, string> = {
      // a built-in's name: the install's own package wins, as an own plugins/<name>.js does
      'app/plugins/rspamd/package.json': '{"name":"rspamd-site","main":"dist/index.js"}',
      'app/plugins/rspamd/dist/index.js': `exports.hook_rcpt = function (next, connection, params) {
  if (params[0].user === 'dir') return next(DENY, 'dir package says no')
  next()
}`,
      // a workspace hoists the npm plugin above the install root
      'node_modules/haraka-plugin-hoisted/package.json': '{"name":"haraka-plugin-hoisted","main":"index.js"}',
      'node_modules/haraka-plugin-hoisted/index.js': `exports.hook_rcpt = function (next, connection, params) {
  if (params[0].user === 'hoisted') return next(DENY, 'hoisted package says no')
  next()
}`,
      'app/config/plugins': 'rspamd\nhoisted\n',
      'app/config/http.ini': '[main]\nenabled=false\n',
      'app/config/smtp.ini': '[main]\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    }
    for (const [f, src] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true })
      fs.writeFileSync(path.join(top, f), src)
    }
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    const server = await createServer({ config: { dir: path.join(root, 'config') }, log: { sinks: [recordSink()] } })
    try {
      const [listener] = await server.listen()
      const c = await Client.connect(listener?.info.port ?? 0)
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<a@b.test>')
      assert.equal(await c.send('RCPT TO:<dir@example.com>'), '550 5.7.1 dir package says no')
      assert.equal(await c.send('RCPT TO:<hoisted@example.com>'), '550 5.7.1 hoisted package says no')
      await c.send('QUIT')
    } finally {
      await server.close()
      delete process.env.HARAKA
      delete process.env.HARAKA_TEST_ROOT
      fs.rmSync(top, { recursive: true, force: true })
    }
  })
})
