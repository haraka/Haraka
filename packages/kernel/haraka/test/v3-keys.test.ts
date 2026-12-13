import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from '#core'
import { readSmtpConfig } from '../src/config.ts'
import { createServer } from '../src/create-server.ts'
import { Client, recordSink } from './support.ts'

const quiet = createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })

/** Boots a v3 install made of `files` (paths under the root), runs `use` with a client, then removes it all. */
async function v3Install(files: Record<string, string>, use: (c: Client) => Promise<void>): Promise<void> {
  const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
  fs.mkdirSync(work, { recursive: true })
  const root = fs.mkdtempSync(path.join(work, 'v3keys-'))
  const base: Record<string, string> = {
    'config/http.ini': '[main]\nenabled=false\n',
    'config/services': 'smtp\n',
    'config/me': 'mx.v3.test\n',
    'config/smtp.ini': 'listen=127.0.0.1:0\nhost_list=example.com\n',
  }
  for (const [f, src] of Object.entries({ ...base, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), src)
  }
  process.env.HARAKA = root
  process.env.HARAKA_TEST_ROOT = root
  try {
    const server = await createServer({ config: { dir: path.join(root, 'config') }, log: { sinks: [recordSink()] } })
    try {
      const [listener] = await server.listen()
      const c = await Client.connect(listener?.info.port ?? 0)
      try {
        await use(c)
      } finally {
        c.close()
      }
    } finally {
      await server.close()
    }
  } finally {
    delete process.env.HARAKA
    delete process.env.HARAKA_TEST_ROOT
    fs.rmSync(root, { recursive: true, force: true })
  }
}

/** A v3 plugin that answers RCPT TO:<name@…> with DENY after `ms`. */
const slowPlugin = (name: string, ms: number) => `exports.hook_rcpt = function (next, connection, params) {
  if (params[0].user !== '${name}') return next()
  setTimeout(() => next(DENY, '${name} waited'), ${ms})
}
`

describe('v3 plugin timeouts', () => {
  it('<name>.timeout and timeout_ms= govern their plugin; the others keep plugin_timeout', async () => {
    await v3Install(
      {
        'plugins/own.js': slowPlugin('own', 300),
        'plugins/line.js': slowPlugin('line', 300),
        'plugins/plain.js': slowPlugin('plain', 300),
        'config/own.timeout': '2\n',
        'config/plugins': 'own\nline timeout_ms=2000\nplain\n',
        'config/smtp.ini': 'listen=127.0.0.1:0\nhost_list=example.com\nplugin_timeout=100ms\n',
      },
      async (c) => {
        await c.read()
        await c.send('EHLO client.test')
        await c.send('MAIL FROM:<a@b.test>')
        assert.equal(await c.send('RCPT TO:<own@example.com>'), '550 5.7.1 own waited')
        assert.equal(await c.send('RCPT TO:<line@example.com>'), '550 5.7.1 line waited')
        assert.match(await c.send('RCPT TO:<plain@example.com>'), /^451 /)
      },
    )
  })

  it('config/plugin_timeout is the default of every plugin, unless smtp.ini sets plugin_timeout', async () => {
    const files = {
      'plugins/plain.js': slowPlugin('plain', 300),
      'config/plugin_timeout': '0.1\n',
      'config/plugins': 'plain\n',
    }
    const plain = async (c: Client) => {
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<a@b.test>')
      return c.send('RCPT TO:<plain@example.com>')
    }
    await v3Install(files, async (c) => assert.match(await plain(c), /^451 /))
    await v3Install(
      { ...files, 'config/smtp.ini': 'listen=127.0.0.1:0\nhost_list=example.com\nplugin_timeout=2s\n' },
      async (c) => assert.equal(await plain(c), '550 5.7.1 plain waited'),
    )
  })

  it('timeout 0: no timeout of its own, the phase deadline still ends it', async () => {
    await v3Install(
      {
        'plugins/plain.js': slowPlugin('plain', 300),
        'config/plain.timeout': '0\n',
        'config/plugins': 'plain\n',
        'config/smtp.ini': 'listen=127.0.0.1:0\nhost_list=example.com\nplugin_timeout=100ms\n',
      },
      async (c) => {
        await c.read()
        await c.send('EHLO client.test')
        await c.send('MAIL FROM:<a@b.test>')
        assert.match(await c.send('RCPT TO:<plain@example.com>'), /^451 /)
      },
    )
  })
})

/** smtp.ini as v4 reads it from a config dir holding `files`. */
async function smtpConfig(files: Record<string, string>) {
  const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
  fs.mkdirSync(work, { recursive: true })
  const dir = fs.mkdtempSync(path.join(work, 'v3keys-cfg-'))
  try {
    for (const [f, src] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), src)
    const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, quiet)
    try {
      return await readSmtpConfig(loader)
    } finally {
      await loader.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('v3 config keys', () => {
  it('reads v3 smtp.ini and connection.ini keys under their v4 names', async () => {
    const cfg = await smtpConfig({
      'smtp.ini': 'inactivity_timeout=900\nforce_shutdown_timeout=600\n',
      'connection.ini': [
        '[headers]',
        'add_received=no',
        'clean_auth_results=disabled',
        'max_received=5',
        '[max]',
        'bytes=0',
        'rcpts=7',
        '[message]',
        'greeting[]=Email It In ESMTP',
        'greeting[]=Second line',
      ].join('\n'),
    })
    assert.equal(cfg.main.idle_timeout, 900_000)
    assert.equal(cfg.main.drain_timeout, 600_000)
    assert.equal(cfg.main.max_message_bytes, 0)
    assert.equal(cfg.main.max_received, 5)
    assert.equal(cfg.main.max_recipients, 7)
    assert.equal(cfg.headers.add_received, false)
    assert.equal(cfg.headers.clean_auth_results, false)
    assert.equal(cfg.main.banner, 'ESMTP Email It In ESMTP\nSecond line')
  })

  it("v4's own key wins; without v3 keys the v4 defaults stay", async () => {
    const both = await smtpConfig({
      'smtp.ini':
        'inactivity_timeout=900\nidle_timeout=1m\nmax_message_bytes=1MB\nmax_recipients=50\nbanner=ESMTP mine\n',
      'connection.ini': '[max]\nbytes=0\nrcpts=0\n[message]\ngreeting[]=theirs\n',
    })
    assert.deepEqual(
      [both.main.idle_timeout, both.main.max_message_bytes, both.main.max_recipients, both.main.banner],
      [60_000, 1024 * 1024, 50, 'ESMTP mine'],
    )
    const none = await smtpConfig({})
    assert.deepEqual(
      [none.main.idle_timeout, none.main.max_message_bytes, none.main.max_recipients, none.main.banner],
      [300_000, 25 * 1024 * 1024, 1000, 'ESMTP Haraka v4 ready'],
    )
  })

  it('v3 inactivity_timeout=0 is its 300 s default; show_version=false drops the version from the banner', async () => {
    const cfg = await smtpConfig({
      'smtp.ini': 'inactivity_timeout=0\n',
      'connection.ini': '[headers]\nshow_version=false\n',
    })
    assert.equal(cfg.main.idle_timeout, 300_000)
    assert.equal(cfg.main.banner, 'ESMTP Haraka ready')
  })

  it('answers with [message] greeting, helo and close, and [uuid] banner_chars', async () => {
    await v3Install(
      {
        'config/connection.ini': [
          '[message]',
          'greeting[]=Email It In ESMTP',
          'greeting[]=Second line',
          'helo=Email It In at your service.',
          'close=closing connection.',
          '[uuid]',
          'banner_chars=6',
        ].join('\n'),
      },
      async (c) => {
        assert.match(await c.read(), /^220-mx\.v3\.test ESMTP Email It In ESMTP \(\S{6}\)\n220 Second line$/)
        assert.match(await c.send('EHLO client.test'), /^250-mx\.v3\.test Hello .*, Email It In at your service\.\n/)
        assert.equal(await c.send('QUIT'), '221 2.0.0 mx.v3.test closing connection.')
      },
    )
  })

  it('[max] bytes, line_length and data_line_length, and [headers] max_received', async () => {
    const probe = `exports.hook_data_post = function (next, connection) {
  const txn = connection.transaction
  txn.message_stream.get_data((data) => {
    next(DENY, 'received=' + txn.header.get_all('Received').length + ' wrapped=' + /x{98}\\r\\n x/.test(data.toString()))
  })
}
`
    await v3Install(
      {
        'plugins/probe.js': probe,
        'config/plugins': 'probe\n',
        'config/connection.ini': '[headers]\nmax_received=2\n[max]\nbytes=0\nline_length=1000\ndata_line_length=100\n',
      },
      async (c) => {
        await c.read()
        assert.match(await c.send('EHLO client.test'), /\n250-SIZE\n/)
        assert.match(await c.send('MAIL FROM:<a@b.test> SIZE=99999999999'), /^250 /)
        assert.match(await c.send(`NOOP ${'n'.repeat(900)}`), /^250 /)
        assert.match(await c.send('RCPT TO:<r@example.com>'), /^250 /)
        await c.send('DATA')
        assert.equal(
          await c.send(`Received: from a\r\nSubject: s\r\n\r\n${'x'.repeat(150)}\r\n.`),
          '550 5.7.1 received=2 wrapped=true',
        )
        await c.send('MAIL FROM:<a@b.test>')
        await c.send('RCPT TO:<r@example.com>')
        await c.send('DATA')
        assert.equal(
          await c.send('Received: from a\r\nReceived: from b\r\nReceived: from c\r\n\r\nbody\r\n.'),
          '550 5.4.6 Too many received headers - possible mail loop',
        )
        assert.equal(await c.send(`NOOP ${'n'.repeat(1000)}`), '421 4.5.2 Command line too long')
      },
    )
  })

  it('[max] data_line_length defaults to the RFC 5321 text line limit of 1000 octets', async () => {
    const probe = `exports.hook_data_post = function (next, connection) {
  connection.transaction.message_stream.get_data((data) => {
    const body = data.toString().split('\\r\\n\\r\\n')[1]
    next(DENY, 'lines=' + body.split('\\r\\n').map((l) => l.length).join(','))
  })
}
`
    await v3Install({ 'plugins/probe.js': probe, 'config/plugins': 'probe\n' }, async (c) => {
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RCPT TO:<r@example.com>')
      await c.send('DATA')
      assert.equal(
        await c.send(`Subject: s\r\n\r\n${'x'.repeat(998)}\r\n..${'y'.repeat(997)}\r\n${'z'.repeat(999)}\r\n.`),
        '550 5.7.1 lines=998,998,998,2,0',
      )
    })
  })

  it('connection.ini [main] postmaster: where RCPT TO:<Postmaster> goes (RFC 5321 §4.5.1)', async () => {
    await v3Install({ 'config/connection.ini': '[main]\npostmaster=<abuse-desk@example.com>\n' }, async (c) => {
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<a@b.test>')
      assert.equal(await c.send('RCPT TO:<Postmaster>'), '250 2.1.5 <abuse-desk@example.com> OK')
    })
    const both = await smtpConfig({
      'smtp.ini': '[main]\npostmaster=pm@example.org\n',
      'connection.ini': '[main]\npostmaster=abuse-desk@example.com\n',
    })
    assert.equal(both.main.postmaster, 'pm@example.org')
    // unset: the first name in config/host_list, else <me>
    const smtpIni = 'listen=127.0.0.1:0\n'
    const first = { 'config/smtp.ini': smtpIni, 'config/host_list': '^.*\\.re\\.test$\nfirst.test\nsecond.test\n' }
    for (const [files, want] of [
      [first, 'postmaster@first.test'],
      [{ 'config/smtp.ini': smtpIni }, 'postmaster@mx.v3.test'],
    ] as const) {
      await v3Install(files, async (c) => {
        await c.read()
        await c.send('EHLO client.test')
        await c.send('MAIL FROM:<a@b.test>')
        assert.equal(await c.send('RCPT TO:<Postmaster>'), `250 2.1.5 <${want}> OK`)
      })
    }
    for (const bad of ['not an address', 'postmaster']) {
      await assert.rejects(
        v3Install({ 'config/connection.ini': `[main]\npostmaster=${bad}\n` }, async () => undefined),
        /smtp\.ini \[main\] postmaster: not an address with a domain/,
      )
    }
  })

  it('connection.ini [main] postel: read as smtp.ini [main] postel when that is unset; v4 defaults to true', async () => {
    assert.equal((await smtpConfig({})).main.postel, true)
    assert.equal((await smtpConfig({ 'connection.ini': '[main]\npostel=false\n' })).main.postel, false)
    assert.equal((await smtpConfig({ 'connection.ini': '[main]\npostel=true\n' })).main.postel, true)
    // the v4 key wins when both files set it
    for (const [smtpIni, connectionIni, want] of [
      ['[main]\npostel=false\n', '[main]\npostel=true\n', false],
      ['[main]\npostel=true\n', '[main]\npostel=false\n', true],
    ] as const) {
      const cfg = await smtpConfig({ 'smtp.ini': smtpIni, 'connection.ini': connectionIni })
      assert.equal(cfg.main.postel, want)
    }
    // a v3 install that keeps v3's `postel = false` refuses long local parts as v3 3.5 did
    const long = `${'l'.repeat(100)}@example.com`
    await v3Install({ 'config/connection.ini': '[main]\npostel = false\n' }, async (c) => {
      await c.read()
      await c.send('EHLO client.test')
      assert.match(
        await c.send(`MAIL FROM:<${long}>`),
        /^501 5\.1\.7 Invalid MAIL FROM address .*local-part exceeds 64 octets$/,
      )
      await c.send('MAIL FROM:<a@b.test>')
      assert.match(
        await c.send(`RCPT TO:<${long}>`),
        /^501 5\.1\.3 Invalid RCPT TO address .*local-part exceeds 64 octets$/,
      )
    })
    // neither file sets it: v4 accepts
    await v3Install({}, async (c) => {
      await c.read()
      await c.send('EHLO client.test')
      assert.equal(await c.send(`MAIL FROM:<${long}>`), `250 2.1.0 <${long}> OK`)
      assert.equal(await c.send(`RCPT TO:<${long}>`), `250 2.1.5 <${long}> OK`)
    })
  })

  it('[max] line_length keeps a bound on the command line buffer', async () => {
    await assert.rejects(
      v3Install({ 'config/connection.ini': '[max]\nline_length=100000000\n' }, async () => undefined),
      /connection\.ini: must be at most 65536/,
    )
  })

  it('GHSA-g6rh-5h46-hgg6: [max] rcpts limits the recipients of a transaction', async () => {
    await v3Install({ 'config/connection.ini': '[max]\nrcpts=2\n' }, async (c) => {
      await c.read()
      await c.send('EHLO client.test')
      await c.send('MAIL FROM:<a@b.test>')
      assert.match(await c.send('RCPT TO:<r1@example.com>'), /^250 /)
      assert.match(await c.send('RCPT TO:<r2@example.com>'), /^250 /)
      assert.equal(await c.send('RCPT TO:<r3@example.com>'), '452 4.5.3 Too many recipients')
    })
    await assert.rejects(
      v3Install({ 'config/connection.ini': '[max]\nrcpts=-1\n' }, async () => undefined),
      /connection\.ini: must be at least 0/,
    )
    await assert.rejects(
      v3Install({ 'config/smtp.ini': 'listen=127.0.0.1:0\nmax_recipients=-1\n' }, async () => undefined),
      /smtp\.ini: must be at least 0/,
    )
  })

  it('boots with log.ini as v3 ships it (format=default, a level in capitals)', async () => {
    await v3Install({ 'config/log.ini': '[main]\nlevel=INFO\ntimestamps=false\nformat=default\n' }, async (c) => {
      assert.match(await c.read(), /^220 /)
    })
  })

  it('closes a session idle for smtp.ini inactivity_timeout seconds', async () => {
    await v3Install(
      { 'config/smtp.ini': 'listen=127.0.0.1:0\nhost_list=example.com\ninactivity_timeout=1\n' },
      async (c) => {
        await c.read()
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<string>((r) => (timer = setTimeout(() => r('still open'), 4000)))
        assert.equal(await Promise.race([c.closed.then(() => 'closed'), late]), 'closed')
        clearTimeout(timer)
      },
    )
  })
})
