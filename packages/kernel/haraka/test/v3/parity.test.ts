import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { waitFor } from '@haraka/testing'
import { queueStoreRef } from '#queue'
import { bundledPluginsDir, Plugin, registry } from '../../src/v3/index.ts'
import { Client } from '../support.ts'

/**
 * The bundled v3 plugins (packages/kernel/haraka/plugins, README.md there) through the real server: an install root outside
 * the repo, config/plugins naming them as v3 did, SMTP over TCP. Each case is a row of docs/reference/v3-plugin-parity.md.
 */

const HELPERS: Record<string, string> = {
  // EHLO names switch the session state the bundled plugins read
  'parity_session.js': `
exports.hook_ehlo = function (next, connection, host) {
  if (host === 'relay.test') connection.relaying = true
  if (host === 'tarpit.test') connection.notes.tarpit = 1
  if (host === 'leaky.test') { connection.notes.auth_user = 'alice@test.com'; connection.notes.auth_passwd = 's3cret-Pass' }
  if (host === 'discard.test') connection.notes.discard = true
  if (host === 'quarantine.test') { connection.notes.quarantine = 'held'; connection.notes.quarantine_action = [OK, 'held for review'] }
  if (host === 'denied.test') return next(DENY, 'helo refused by parity_session')
  if (host === 'reset.test') return connection.reset_transaction(() => connection.init_transaction(() => next()))
  next()
}
exports.hook_rcpt = function (next, connection, params) {
  if (params[0].user === 'nobody') return next(DENYSOFT, 'nobody here')
  next()
}
`,
  'parity_capture.js': `
exports.hook_queue = function (next, connection) {
  const txn = connection.transaction
  txn.message_stream.get_data((data) => {
    server.notes.captured = { message: data.toString(), notes: { block_me: txn.notes.block_me } }
    next(OK, 'captured')
  })
}
`,
}

const CONFIG: Record<string, string> = {
  me: 'mx.test\n',
  'http.ini': '[main]\nenabled=false\n',
  'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  host_list: 'test.com\n^mx[0-9]+\\.hl\\.test$\n',
  host_list_regex: '.*\\.regex\\.test\n',
  'block_me.recipient': 'block@test.com\n',
  'block_me.senders': 'admin@test.com\n',
  'data.signatures': 'cheap pills\n',
  'tarpit.ini': '[main]\nhooks_to_delay=mail\n',
}

let root: string
const cfg = () => path.join(root, 'config')

/** The listener of every directory watch @haraka/config starts, with the directory. */
const configWatches: { dir: string; listener: (event: string, name: string | null) => void }[] = []
const watch = fs.watch

async function serve(plugins: string[]): Promise<{ port: number; server: Server; stop(): Promise<void> }> {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugins.join('\n')}\n`)
  const server = await createServer({
    config: { dir: cfg(), watch: false },
    log: { sinks: [{ format: 'json', write: () => undefined }], level: 'emerg' },
  })
  const listeners = await server.listen()
  return { port: listeners[0]?.info.port ?? 0, server, stop: () => server.close() }
}

/** One transaction; returns every reply after the greeting. */
async function session(
  port: number,
  { ehlo = 'client.test', from = 'sender@remote.test', to = ['user@test.com'], body = 'Subject: hi\r\n\r\nhello\r\n' },
): Promise<string[]> {
  const c = await Client.connect(port)
  await c.read()
  const replies = [await c.send(`EHLO ${ehlo}`), await c.send(`MAIL FROM:<${from}>`)]
  for (const rcpt of to) replies.push(await c.send(`RCPT TO:<${rcpt}>`))
  if (replies.some((r) => /^2/.test(r) === false && !/^250-/.test(r))) {
    c.close()
    return replies
  }
  replies.push(await c.send('DATA'))
  c.write(`${body}.\r\n`)
  replies.push(await c.read())
  await c.send('QUIT')
  c.close()
  return replies
}

const last = (r: string[]) => r[r.length - 1] as string
const captured = () =>
  (registry.server.notes as { captured?: { message: string; notes: Record<string, unknown> } }).captured

before(() => {
  fs.watch = ((dir: string, options: object, listener: (event: string, name: string | null) => void) => {
    configWatches.push({ dir, listener })
    return watch(dir, options, listener)
  }) as typeof fs.watch
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-'))
  fs.mkdirSync(path.join(root, 'plugins'))
  for (const [f, src] of Object.entries(HELPERS)) fs.writeFileSync(path.join(root, 'plugins', f), src)
  fs.mkdirSync(cfg())
  for (const [f, text] of Object.entries(CONFIG)) fs.writeFileSync(path.join(cfg(), f), text)
  process.env.HARAKA = root
  process.env.HARAKA_TEST_ROOT = root
})
after(() => {
  fs.watch = watch
  delete process.env.HARAKA
  delete process.env.HARAKA_TEST_ROOT
  fs.rmSync(root, { recursive: true, force: true })
})

describe('bundled v3 plugins, unchanged, through createServer', () => {
  it('record_envelope_addresses adds X-Envelope-From and X-Envelope-To', async () => {
    const s = await serve(['parity_session', 'record_envelope_addresses', 'rcpt_to.in_host_list', 'parity_capture'])
    try {
      assert.match(last(await session(s.port, {})), /^250 2\.0\.0 captured \(\S+\)$/)
      const msg = captured()?.message ?? ''
      assert.match(msg, /^X-Envelope-To: user@test\.com$/m)
      assert.match(msg, /^X-Envelope-From: sender@remote\.test$/m)
    } finally {
      await s.stop()
    }
  })

  it('rcpt_to.in_host_list accepts host_list names and regexes and host_list_regex domains, refuses others, anti_spoof', async () => {
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'parity_capture'])
    try {
      const ok = await session(s.port, { to: ['user@test.com', 'x@a.regex.test', 'y@MX1.hl.test'] })
      assert.match(ok[2] as string, /^250 /)
      assert.match(ok[3] as string, /^250 /)
      // haraka/Haraka#3719: a ^…$ entry in host_list is a regex, anchored as a whole
      assert.match(ok[4] as string, /^250 /)
      const unanchored = await session(s.port, { to: ['y@mx1.hl.test.elsewhere.test'] })
      assert.match(last(unanchored), /^550 /)
      const no = await session(s.port, { to: ['user@elsewhere.test'] })
      assert.equal(last(no), '550 5.7.1 I cannot deliver mail for <user@elsewhere.test>')
      const local = await session(s.port, { ehlo: 'relay.test', from: 'me@test.com', to: ['far@elsewhere.test'] })
      assert.match(local[2] as string, /^250 /)
      // read as missing above: @haraka/config sees the new file when its watcher reloads it (5 s debounce). Its watch is
      // told of the file here: a macOS event can come late or not at all.
      fs.writeFileSync(path.join(cfg(), 'host_list.anti_spoof'), 'true\n')
      const watched = configWatches.filter((w) => fs.realpathSync(w.dir) === fs.realpathSync(cfg()))
      assert.ok(watched.length > 0)
      for (const w of watched) w.listener('rename', 'host_list.anti_spoof')
      const refused = "550 5.7.1 Mail from domain 'test.com' is not allowed from your host"
      await waitFor(
        async () => (await session(s.port, { from: 'ceo@test.com' }))[1] === refused,
        'the anti_spoof reload',
        { timeoutMs: 15_000, intervalMs: 250 },
      )
    } finally {
      fs.rmSync(path.join(cfg(), 'host_list.anti_spoof'), { force: true })
      await s.stop()
    }
  })

  it('data.signatures refuses a body with a signature', async () => {
    const s = await serve(['rcpt_to.in_host_list', 'data.signatures', 'parity_capture'])
    try {
      const bad = await session(s.port, { body: 'Subject: deal\r\n\r\nbuy cheap pills now\r\n' })
      assert.equal(last(bad), '550 5.7.1 Mail matches a known spam signature')
      assert.match(last(await session(s.port, {})), /^250 2\.0\.0 captured \(\S+\)$/)
    } finally {
      await s.stop()
    }
  })

  it('block_me appends the forwarded From to mail_from.blocklist and pretends to queue', async () => {
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'block_me', 'parity_capture'])
    const blocklist = path.join(cfg(), 'mail_from.blocklist')
    try {
      const body = 'Subject: Fwd: spam\r\n\r\n---- Forwarded ----\r\nFrom: Spammer <spam@bad.test>\r\n\r\nbuy\r\n'
      const refused = await session(s.port, {
        ehlo: 'relay.test',
        from: 'nobody@test.com',
        to: ['block@test.com'],
        body,
      })
      assert.equal(last(refused), '550 5.7.1 You are not allowed to block mail, nobody@test.com')
      const ok = await session(s.port, { ehlo: 'relay.test', from: 'admin@test.com', to: ['block@test.com'], body })
      assert.match(last(ok), /^250 /)
      await waitFor(() => fs.existsSync(blocklist), 'the blocklist file')
      assert.equal(fs.readFileSync(blocklist, 'utf8'), 'spam@bad.test\n')
    } finally {
      fs.rmSync(blocklist, { force: true })
      await s.stop()
    }
  })

  it('prevent_credential_leaks (an install copy of the v3 file, over the native port) reads notes.auth_passwd', async () => {
    const own = path.join(root, 'plugins', 'prevent_credential_leaks.js')
    fs.copyFileSync(path.join(bundledPluginsDir, 'prevent_credential_leaks.js'), own)
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'prevent_credential_leaks', 'parity_capture'])
    try {
      const body = 'Subject: login\r\n\r\nmy login is alice and the password is s3cret-Pass\r\n'
      const r = await session(s.port, { ehlo: 'leaky.test', body })
      assert.equal(last(r), '550 5.7.1 Credential leak detected: never give out your username/password to anyone!')
      assert.match(last(await session(s.port, { ehlo: 'leaky.test' })), /^250 2\.0\.0 captured \(\S+\)$/)
    } finally {
      fs.rmSync(own)
      await s.stop()
    }
  })

  it('tarpit delays hooks by connection.notes.tarpit both before and during a transaction (#3641)', async () => {
    fs.writeFileSync(path.join(cfg(), 'tarpit.ini'), '[main]\nhooks_to_delay=ehlo,mail\n')
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'tarpit', 'parity_capture'])
    try {
      const c = await Client.connect(s.port)
      await c.read()
      const tEhlo = performance.now()
      assert.match(await c.send('EHLO tarpit.test'), /^250/)
      assert.ok(performance.now() - tEhlo >= 950, 'should delay ehlo when connection.transaction is null')
      const tMail = performance.now()
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.ok(performance.now() - tMail >= 950)
      c.close()
    } finally {
      fs.writeFileSync(path.join(cfg(), 'tarpit.ini'), CONFIG['tarpit.ini'] as string)
      await s.stop()
    }
  })

  it('queue/discard drops mail when notes.discard is set; queue/test writes the message to the temp dir', async () => {
    // queue/test reads os.tmpdir() as it loads, which concurrent runs share: give it a directory of this run's own
    const tmpdir = process.env.TMPDIR
    process.env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-parity-queue-test-'))
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'queue/discard', 'queue/test'])
    try {
      assert.match(last(await session(s.port, { ehlo: 'discard.test' })), /^250 /)
      assert.deepEqual(fs.readdirSync(os.tmpdir()), [])
      assert.match(last(await session(s.port, {})), /^250 /)
      const written = fs.readdirSync(os.tmpdir())
      assert.equal(written.length, 1)
      assert.match(written[0] as string, /^mail_.*\.eml$/)
      assert.match(fs.readFileSync(path.join(os.tmpdir(), written[0] as string), 'utf8'), /hello/)
    } finally {
      await s.stop()
      fs.rmSync(os.tmpdir(), { recursive: true, force: true })
      if (tmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = tmpdir
    }
  })

  it('process_title sets the process title from server notes', async () => {
    const s = await serve(['rcpt_to.in_host_list', 'process_title', 'parity_capture'])
    const title = process.title
    try {
      await session(s.port, {})
      await waitFor(() => /^Haraka/.test(process.title), 'the process title')
      assert.match(process.title, /^Haraka cn=\d+ cc=\d+ .* msgs=\d+/)
    } finally {
      await s.stop()
      process.title = title
    }
  })

  it('process_title in a worker answers every session and titles the worker with its own counters', async () => {
    const title = process.title
    const send = process.send
    // a supervised worker always has the IPC channel the plugin's timer reports on; the test runner gives none
    process.send = () => true
    process.env.HARAKA_WORKER = '1'
    const s = await serve(['rcpt_to.in_host_list', 'process_title', 'parity_capture'])
    try {
      assert.match(last(await session(s.port, {})), /^250 2\.0\.0 captured \(\S+\)$/)
      await waitFor(() => /^Haraka \(worker\) cn=1 /.test(process.title), 'the worker title')
      assert.match(process.title, / msgs=1\/1 /)
    } finally {
      await s.stop()
      delete process.env.HARAKA_WORKER
      process.send = send
      process.title = title
    }
  })

  it('queue/qmail-queue pipes the message and the envelope to qmail-queue', async () => {
    const out = path.join(root, 'qmail')
    fs.mkdirSync(out)
    const bin = path.join(root, 'qmail-queue')
    // qmail-queue(8): the message on fd 0, the envelope on fd 1
    fs.writeFileSync(bin, `#!/bin/sh\ncat > ${out}/msg\ncat <&1 > ${out}/env\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(cfg(), 'qmail-queue.path'), `${bin}\n`)
    const s = await serve(['rcpt_to.in_host_list', 'queue/qmail-queue'])
    try {
      assert.match(
        last(await session(s.port, { to: ['user@test.com', 'two@test.com'] })),
        /^250 2\.0\.0 Queued! \(\S+\)$/,
      )
      assert.match(fs.readFileSync(path.join(out, 'msg'), 'utf8'), /\nSubject: hi\n\nhello\n$/)
      assert.equal(
        fs.readFileSync(path.join(out, 'env'), 'latin1'),
        'Fsender@remote.test\0Tuser@test.com\0Ttwo@test.com\0\0',
      )
    } finally {
      await s.stop()
    }
  })

  it('queue/deliver hands the transaction to the v4 queue through the outbound shim', async () => {
    for (const plugin of ['queue/deliver']) {
      const s = await serve(['parity_session', 'rcpt_to.in_host_list', plugin])
      try {
        const queue = s.server.services.get(queueStoreRef)
        const before = (await queue.stats()).items
        const ehlo = plugin === 'queue/deliver' ? 'relay.test' : 'client.test'
        const to = plugin === 'queue/deliver' ? ['far@elsewhere.test'] : ['user@test.com']
        const from = plugin === 'queue/deliver' ? 'me@test.com' : 'sender@remote.test'
        const r = await session(s.port, { ehlo, from, to })
        assert.match(last(r), /^250 2\.0\.0 queued as /, plugin)
        assert.equal((await queue.stats()).items, before + 1, plugin)
      } finally {
        await s.stop()
      }
    }
  })

  it('loads a scoped package plugin by its config/plugins name', async () => {
    const dir = path.join(root, 'node_modules', '@acme', 'haraka-plugin-hello')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"@acme/haraka-plugin-hello","main":"index.js"}')
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      "exports.hook_rcpt = function (next, connection, params) { next(params[0].user === 'nope' ? DENY : OK) }\n",
    )
    const s = await serve(['@acme/haraka-plugin-hello', 'parity_capture'])
    try {
      assert.equal(last(await session(s.port, { to: ['nope@test.com'] })), '550 5.7.1 <nope@test.com> denied')
      assert.match(last(await session(s.port, { to: ['yes@anywhere.test'] })), /^250 2\.0\.0 captured \(\S+\)$/)
    } finally {
      await s.stop()
    }
  })

  it("an install's own copy of a bundled plugin takes precedence", async () => {
    const own = path.join(root, 'plugins', 'data.signatures.js')
    const v3 = fs.readFileSync(path.join(bundledPluginsDir, 'data.signatures.js'), 'utf8')
    fs.writeFileSync(own, v3.replace('Mail matches a known spam signature', 'local copy says no'))
    const s = await serve(['rcpt_to.in_host_list', 'data.signatures', 'parity_capture'])
    try {
      const bad = await session(s.port, { body: 'Subject: deal\r\n\r\nbuy cheap pills now\r\n' })
      assert.equal(last(bad), '550 5.7.1 local copy says no')
    } finally {
      fs.rmSync(own)
      await s.stop()
    }
  })

  it('delay_deny holds pre-DATA refusals until rcpt_ok (the v4 deny hook)', async () => {
    const s = await serve(['delay_deny', 'parity_session', 'rcpt_to.in_host_list', 'parity_capture'])
    try {
      const c = await Client.connect(s.port)
      await c.read()
      assert.match(await c.send('EHLO denied.test'), /^250-/)
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.equal(await c.send('RCPT TO:<user@test.com>'), '550 5.7.1 helo refused by parity_session')
      c.close()
      const r = await session(s.port, { to: ['nobody@test.com', 'user@test.com'] })
      assert.equal(r[2], '450 4.7.1 nobody here')
      assert.match(r[3] as string, /^250 /)
    } finally {
      await s.stop()
    }
  })

  it('queue/quarantine writes the message under quarantine_path and answers with quarantine_action', async () => {
    const dir = path.join(root, 'quarantine')
    fs.writeFileSync(path.join(cfg(), 'quarantine.ini'), `[main]\nquarantine_path=${dir}\n`)
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'queue/quarantine'])
    try {
      assert.match(last(await session(s.port, { ehlo: 'quarantine.test' })), /^250 2\.0\.0 held for review \(\S+\)$/)
      const [day] = fs.readdirSync(path.join(dir, 'held'))
      const [file] = fs.readdirSync(path.join(dir, 'held', day as string))
      assert.match(fs.readFileSync(path.join(dir, 'held', day as string, file as string), 'utf8'), /\nhello\n$/)
    } finally {
      await s.stop()
    }
  })

  it('takes a plugin timeout from <name>.timeout, else plugin_timeout, else 30 s, as v3 did', () => {
    fs.writeFileSync(path.join(cfg(), 'tarpit.timeout'), '2.5\n')
    try {
      assert.equal(new Plugin('tarpit').timeout, 2.5)
      assert.equal(new Plugin('data.signatures').timeout, 30)
    } finally {
      fs.rmSync(path.join(cfg(), 'tarpit.timeout'))
    }
  })

  it('loads a v3 renamed plugin under its new name (max_unrecognized_commands → limit)', async () => {
    const dir = path.join(root, 'node_modules', 'haraka-plugin-limit')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"haraka-plugin-limit","main":"index.js"}')
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      "exports.hook_unrecognized_command = function (next) { next(DENYDISCONNECT, 'limit stand-in') }\n",
    )
    const s = await serve(['max_unrecognized_commands'])
    try {
      const c = await Client.connect(s.port)
      await c.read()
      assert.equal(await c.send('XFROB'), '521 5.5.1 limit stand-in')
      c.close()
    } finally {
      await s.stop()
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('reset_transaction and init_transaction call back, as plugins chain them', async () => {
    const s = await serve(['parity_session', 'rcpt_to.in_host_list', 'parity_capture'])
    try {
      assert.match(last(await session(s.port, { ehlo: 'reset.test' })), /^250 2\.0\.0 captured \(\S+\)$/)
    } finally {
      await s.stop()
    }
  })
})
