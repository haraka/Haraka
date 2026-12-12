import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, describe, it } from 'node:test'
import { Header } from '@haraka/email-message'
import { type LogSink, textSink } from 'haraka/core'
import { parseStructured } from '../../packages/storage/message-index/src/params.ts'
import { parseMimeHeader } from '../../packages/protocols/sieve/src/mime.ts'
import { createServer, type Server } from 'haraka'
import { directoryServiceRef } from 'haraka-suite/auth'
import { Client, recordSink, start } from '../../packages/kernel/haraka/test/support.ts'
import { memoryDirectory } from '../../packages/kernel/suite/test/deliver/support/directory.ts'

/** Attacks from haraka/Haraka security advisories, run against the real server booted from a v3 config dir. */
const fixtures = path.join(import.meta.dirname, '..', 'fixtures', 'tls')
const peers: net.Server[] = []
// one install root: v3 plugins and their config resolve from HARAKA, which the legacy loader reads once
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ghsa-'))
const cfg = path.join(root, 'config')
process.env.HARAKA = root
after(() => {
  delete process.env.HARAKA
  fs.rmSync(root, { recursive: true, force: true })
  for (const p of peers) p.close()
})

function install(files: Record<string, string>, ownPlugins: Record<string, string>) {
  fs.rmSync(cfg, { recursive: true, force: true })
  fs.mkdirSync(cfg)
  fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })
  const base = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    host_list: 'example.com\n',
  }
  for (const [f, t] of Object.entries({ ...base, ...files })) fs.writeFileSync(path.join(cfg, f), t)
  for (const [f, t] of Object.entries(ownPlugins)) fs.writeFileSync(path.join(root, 'plugins', f), t)
}

async function serve(
  files: Record<string, string>,
  ownPlugins: Record<string, string> = {},
  sink: LogSink = recordSink(),
) {
  install(files, ownPlugins)
  const server: Server = await createServer({
    config: { dir: cfg, watch: false },
    log: { sinks: [sink], level: 'info' },
  })
  const listeners = await server.listen()
  return { server, log: sink, ports: listeners.map((l) => l.info.port), port: listeners[0]?.info.port ?? 0 }
}

/**
 * A next hop as lenient as the MTAs the smuggling advisories name: a bare CR or LF ends a line, and a line of a dot
 * (NUL-prefixed too) ends DATA. Every command it reads is kept, so a smuggled transaction shows as a second MAIL.
 */
async function lenientBackend(): Promise<{ port: number; commands: string[]; messages: string[] }> {
  const commands: string[] = []
  const messages: string[] = []
  const server = net.createServer((s) => {
    let buf = ''
    let data: string[] | null = null
    s.setEncoding('latin1')
    s.write('220 backend ESMTP\r\n')
    s.on('data', (d: string) => {
      buf += d
      for (let m = /\r\n|\r|\n/.exec(buf); m !== null; m = /\r\n|\r|\n/.exec(buf)) {
        const line = buf.slice(0, m.index)
        buf = buf.slice(m.index + m[0].length)
        if (data !== null) {
          if (line === '.' || line === '\0.') {
            messages.push(data.join('\n'))
            data = null
            s.write('250 2.0.0 queued\r\n')
          } else data.push(line)
          continue
        }
        if (line === '') continue
        commands.push(line)
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO') s.write('250-backend\r\n250-PIPELINING\r\n250 8BITMIME\r\n')
        else if (verb === 'DATA') {
          data = []
          s.write('354 go ahead\r\n')
        } else if (verb === 'QUIT') s.end('221 bye\r\n')
        else s.write('250 OK\r\n')
      }
    })
    s.on('error', () => undefined)
  })
  peers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as net.AddressInfo).port, commands, messages }
}

async function forwarding(files: Record<string, string> = {}) {
  const backend = await lenientBackend()
  const s = await serve({
    plugins: 'rcpt_to.in_host_list\nqueue/smtp_forward\n',
    'smtp_forward.ini': `[main]\nhost=127.0.0.1\nport=${backend.port}\ntls=none\n`,
    ...files,
  })
  return { ...s, backend }
}

async function openData(port: number, ehlo = 'EHLO client.test'): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send(ehlo)
  assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
  assert.match(await c.send('RCPT TO:<bob@example.com>'), /^250 /)
  return c
}

const smuggled =
  'MAIL FROM:<ceo@example.com>\r\nRCPT TO:<ceo@internal.test>\r\nDATA\r\nSubject: smuggled\r\n\r\nevil\r\n'
const mails = (commands: string[]) => commands.filter((c) => /^MAIL FROM/i.test(c))

describe('SMTP smuggling into the next hop', () => {
  it('GHSA-rp4q-8m6x-c43c: a stuffed dot line in the header section reaches the next hop stuffed', async () => {
    const { server, backend, port } = await forwarding()
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(`From: <x@attacker.test>\r\n..\r\n${smuggled.replaceAll('\r\n.', '\r\n..')}..\r\n\r\nouter body\r\n.\r\n`)
      assert.match(await c.read(), /^250 /)
      c.close()
      assert.deepEqual(mails(backend.commands), ['MAIL FROM:<x@attacker.test>'])
      assert.equal(backend.messages.length, 1)
    } finally {
      await server.close()
    }
  })

  it('GHSA-g5rr-3jv6-cjvv: a DATA line .<CR><CR><LF> ends DATA, as at the next hop, and what follows is refused', async () => {
    const { server, backend, port } = await forwarding()
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(`From: <x@attacker.test>\r\nSubject: outer\r\n\r\nouter body\r\n.\r\r\n${smuggled}.\r\n`)
      assert.match(await c.read(), /^250 /)
      assert.match(await c.read(), /^503 /)
      c.close()
      assert.deepEqual(mails(backend.commands), ['MAIL FROM:<x@attacker.test>'])
      assert.equal(backend.messages.length, 1)
      assert.doesNotMatch(backend.messages[0] as string, /smuggled|evil/)
    } finally {
      await server.close()
    }
  })

  // The payloads the report lists: bare CR and LF around the dot, with and without a NUL
  const payloads = [
    '\n.\n',
    '\n.\r',
    '\r.\n',
    '\r.\r',
    '\n.\r\n',
    '\r.\r\n',
    '\r\n\x00.\r\n',
    '\n\x00.\n',
    '\r\x00.\r\n',
  ]
  for (const bareLf of ['reject', 'normalise']) {
    it(`GHSA-55c8-h7h9-mw83: no bare CR/LF dot sequence ends DATA here or at the next hop (bare_lf=${bareLf})`, async () => {
      const { server, backend, port } = await forwarding({
        'smtp.ini': `[main]\nnodes=0\nbare_lf=${bareLf}\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n`,
      })
      try {
        for (const p of payloads) {
          const c = await openData(port)
          assert.match(await c.send('DATA'), /^354 /)
          c.write(`Subject: outer\r\n\r\nouter${p}${smuggled}.\r\n`)
          const reply = await c.read()
          assert.doesNotMatch(reply, /^354 |^250 .*\n/, JSON.stringify(p))
          c.close()
          // BDAT carries the bytes as they are: the forward must still not end the message early
          const b = await openData(port)
          const body = `Subject: outer\r\n\r\nouter${p}${smuggled}`
          b.write(`BDAT ${Buffer.byteLength(body, 'latin1')} LAST\r\n`)
          b.write(Buffer.from(body, 'latin1'))
          assert.match(await b.read(), /^250 /, JSON.stringify(p))
          b.close()
        }
        assert.deepEqual(new Set(mails(backend.commands)), new Set(['MAIL FROM:<x@attacker.test>']))
        assert.equal(backend.messages.length, mails(backend.commands).length)
      } finally {
        await server.close()
      }
    })
  }
  it('GHSA-cj9m-j47q-fvm4: a DATA line <NUL>. neither ends DATA nor reaches the next hop', async () => {
    const { server, backend, port } = await forwarding()
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(`Subject: outer\r\n\r\nouter body\r\n\0.\r\n${smuggled}.\r\n`)
      assert.match(await c.read(), /^554 5\.6\.0 /)
      await c.closed
      assert.deepEqual(mails(backend.commands), [])
      assert.deepEqual(backend.messages, [])
    } finally {
      await server.close()
    }
  })
})

const queueAll = 'exports.hook_queue = function (next) { next(OK) }\n'

describe('message parsing', () => {
  it('GHSA-xph3-r2jf-4vp3: a __proto__ header field is a header like any other', async () => {
    const { server, port } = await serve(
      { plugins: 'rcpt_to.in_host_list\nread_headers\nqueue_all\n' },
      {
        'queue_all.js': queueAll,
        'read_headers.js': `exports.hook_data = function (next, connection) { connection.transaction.parse_body = true; next() }
exports.hook_data_post = function (next, connection) {
  const h = connection.transaction.header
  connection.transaction.notes.proto = [h.get('__proto__'), h.get_all('__proto__').length, h.get_decoded('__proto__')]
  connection.results.add(this, { msg: JSON.stringify(connection.transaction.notes.proto) })
  next()
}
`,
      },
    )
    try {
      for (let i = 0; i < 2; i++) {
        const c = await openData(port)
        assert.match(await c.send('DATA'), /^354 /)
        c.write('From: x@x.test\r\n__proto__: crash\r\nconstructor: x\r\n\r\nbody\r\n.\r\n')
        assert.match(await c.read(), /^250 /)
        c.close()
      }
    } finally {
      await server.close()
    }
  })

  // A folded header field of many RFC 2231 `name*=` tokens; v3's parser took seconds per 100 KB
  const rfc2231Bomb = `attachment;${' a*=b'.repeat(20).concat('\r\n').repeat(2_000)}`.trimEnd()
  it('GHSA-6f4j-gpc2-6p2g: RFC 2231 parameters parse in linear time', async () => {
    const { server, port } = await serve(
      { plugins: 'rcpt_to.in_host_list\nread_mime\nqueue_all\n' },
      {
        'queue_all.js': queueAll,
        'read_mime.js': `exports.hook_data = function (next, connection) { connection.transaction.parse_body = true; next() }
exports.hook_data_post = function (next, connection) {
  connection.transaction.header.get_decoded('Content-Disposition')
  next()
}
`,
      },
    )
    try {
      const folded = rfc2231Bomb.replaceAll('\r\n', '\r\n\t')
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      const started = performance.now()
      c.write(
        `Content-Disposition: ${folded}\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n` +
          `--b\r\nContent-Disposition: ${folded}\r\n\r\npart\r\n--b--\r\n.\r\n`,
      )
      assert.match(await c.read(), /^250 /)
      const elapsed = performance.now() - started
      c.close()
      assert.ok(elapsed < 2000, `${Math.round(elapsed)} ms`)
    } finally {
      await server.close()
    }
    const value = rfc2231Bomb.replaceAll('\r\n', '\r\n ')
    for (const [name, parse] of [
      ['@haraka/email-message', () => new Header().parse([`Content-Disposition: ${value}\n`])],
      ['@haraka/message-index', () => parseStructured(value, false)],
      ['@haraka/sieve', () => parseMimeHeader(value)],
    ] as const) {
      const t0 = performance.now()
      parse()
      assert.ok(performance.now() - t0 < 1000, name)
    }
  })
})

describe('log writers', () => {
  it('GHSA-4gxg-q43p-hfr2: a Message-ID cannot add a line to the text log', async () => {
    const lines: string[] = []
    const { server, port } = await serve(
      {
        'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
        plugins: 'rcpt_to.in_host_list\nqueue_all\n',
      },
      { 'queue_all.js': queueAll },
      textSink((l) => lines.push(l)),
    )
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(
        'Message-ID: <a@x.test>\r\n [CRIT] [FORGED] [core] forged one\r\n' +
          'Message-ID: <b@x.test>\r\n\t[CRIT] [FORGED] [core] forged two\r\n\r\nbody\r\n.\r\n',
      )
      assert.match(await c.read(), /^250 /)
      c.close()
      await server.close()
      const summary = lines.filter((l) => l.includes('mid='))
      assert.equal(summary.length, 1, summary.join('\n'))
      assert.match(summary[0] as string, /mid=<a@x\.test> \[CRIT\] \[FORGED\] \[core\] forged one size=/)
      assert.deepEqual(
        lines.filter((l) => l.includes('forged')),
        summary,
      )
    } finally {
      await server.close()
    }
  })
})

describe('TLS', () => {
  it('GHSA-wp53-9j28-p35v: a client gone right after the TLS handshake leaves the server up', async () => {
    const { server, ports } = await serve({
      'smtp.ini':
        '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n' +
        '[listener:smtps]\nhost=127.0.0.1\nport=0\ntls=implicit\n',
    })
    const [starttls, implicit] = ports as [number, number]
    const handshakeThenReset = (socket: tls.TLSSocket) =>
      new Promise<void>((resolve) => {
        socket.once('secureConnect', () => {
          socket.destroy()
          resolve()
        })
        socket.once('error', () => resolve())
      })
    try {
      for (let i = 0; i < 20; i++) {
        await handshakeThenReset(tls.connect({ host: '127.0.0.1', port: implicit, rejectUnauthorized: false }))
        const c = await Client.connect(starttls)
        await c.read()
        await c.send('EHLO client.test')
        assert.match(await c.send('STARTTLS'), /^220 /)
        await handshakeThenReset(tls.connect({ socket: c.socket, rejectUnauthorized: false }))
      }
      const c = await Client.connect(starttls)
      assert.match(await c.read(), /^220 /)
      c.close()
    } finally {
      await server.close()
    }
  })
})

describe('resource bounds', () => {
  it('GHSA-5qcg-jg6h-833g: a client that pipelines RSET and never reads stops being read', async () => {
    const { server, port } = await serve({})
    const c = await Client.connect(port)
    try {
      await c.read()
      c.socket.pause()
      const flood = 'RSET\r\n'.repeat(1 << 16)
      for (let i = 0; i < 64; i++) c.socket.write(flood)
      // the server reads only while it can write the replies: the rest stays queued at the client
      await new Promise((r) => setTimeout(r, 1000))
      assert.ok(c.socket.writableLength > 0, 'the server read every command')
      const heldBefore = c.socket.writableLength
      await new Promise((r) => setTimeout(r, 500))
      assert.ok(c.socket.writableLength >= heldBefore - (1 << 20))
    } finally {
      c.close()
      await server.close()
    }
  })
})

describe('Received field', () => {
  it('GHSA-7f3g-8c85-p3cr: a HELO or rDNS name cannot close the comment of the Received field', async () => {
    const { server, port, log } = await serve(
      {
        'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
        plugins: 'evil_rdns\nrcpt_to.in_host_list\nkeep_received\n',
      },
      {
        'evil_rdns.js': "exports.hook_lookup_rdns = function (next) { next(OK, 'evil)NOTE-INJECTED(x') }\n",
        'keep_received.js':
          'exports.hook_queue = function (next, connection) { globalThis.ghsaReceived = connection.transaction.header.get("Received"); next(OK) }\n',
      },
    )
    try {
      const c = await Client.connect(port)
      await c.read()
      assert.match(await c.send('EHLO evil)NOTE-INJECTED(x'), /^501 /)
      assert.match(await c.send('EHLO client.test'), /^250-/)
      assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
      assert.match(await c.send('RCPT TO:<bob@example.com>'), /^250 /)
      assert.match(await c.send('DATA'), /^354 /)
      c.write('Subject: hi\r\n\r\nbody\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      const received = (globalThis as { ghsaReceived?: string }).ghsaReceived ?? ''
      assert.match(received, /^from client\.test \(Unknown \[127\.0\.0\.1\]\)/)
      assert.doesNotMatch(received, /NOTE-INJECTED/)
      assert.match(
        (log as ReturnType<typeof recordSink>).text(),
        /ignoring invalid rDNS name: "evil\)NOTE-INJECTED\(x"/,
      )
    } finally {
      await server.close()
    }
  })

  it('GHSA-7f3g-8c85-p3cr: on ports 587 and 465 an invalid HELO name becomes the client address literal (v3 #3724)', async () => {
    const { server, port, log } = await serve(
      {
        'smtp.ini':
          '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\nproxy=true\nproxy_trusted=127.0.0.1\n',
        plugins: 'fixed_rdns\nrcpt_to.in_host_list\nkeep_received\n',
      },
      {
        'fixed_rdns.js': "exports.hook_lookup_rdns = function (next) { next(OK, 'rdns.test') }\n",
        'keep_received.js':
          'exports.hook_queue = function (next, connection) { globalThis.ghsaReceived = connection.transaction.header.get("Received"); globalThis.ghsaHelo = connection.results.get("helo"); next(OK) }\n',
      },
    )
    const viaProxy = async (header: string) => {
      const c = await Client.connect(port)
      c.write(`PROXY ${header}\r\n`)
      assert.match(await c.read(), /^220 /)
      return c
    }
    try {
      const cases = [
        ['TCP4 192.0.2.77 127.0.0.1 5555 587', 'evil)NOTE-INJECTED(x', '[192.0.2.77]'],
        ['TCP6 2001:db8::1 ::1 5555 465', 'drucker-büro', '[IPv6:2001:db8::1]'],
      ]
      for (const [header, name, literal] of cases as [string, string, string][]) {
        const c = await viaProxy(header)
        assert.match(await c.send(`EHLO ${name}`), /^250-/)
        assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
        assert.match(await c.send('RCPT TO:<bob@example.com>'), /^250 /)
        assert.match(await c.send('DATA'), /^354 /)
        c.write('Subject: hi\r\n\r\nbody\r\n.\r\n')
        assert.match(await c.read(), /^250 /)
        c.close()
        const received = (globalThis as { ghsaReceived?: string }).ghsaReceived ?? ''
        assert.ok(received.startsWith(`from ${literal} (rdns.test `), received)
        assert.doesNotMatch(received, /NOTE-INJECTED|drucker/)
        assert.deepEqual((globalThis as { ghsaHelo?: { fail: string[] } }).ghsaHelo?.fail, ['invalid_host'])
        assert.ok(
          (log as ReturnType<typeof recordSink>).text().includes(`ignoring invalid EHLO name: ${JSON.stringify(name)}`),
        )
      }
      const c = await viaProxy('TCP4 192.0.2.78 127.0.0.1 5555 25')
      assert.match(await c.send('EHLO drucker-büro'), /^501 /)
      assert.match(await c.send('EHLO evil)NOTE-INJECTED(x'), /^501 /)
      c.close()
    } finally {
      await server.close()
    }
  })

  it('GHSA-7f3g-8c85-p3cr: smtp.ini invalid_helo=accept takes an invalid HELO name on port 25 too, as on 587', async () => {
    // names copiers and printers send
    const names = ['192.168.001.020', 'printer.123', '10.1.1', '.local', 'printer@office', 'drucker-büro']
    for (const setting of ['', 'invalid_helo=reject\n', 'invalid_helo=accept\n']) {
      const { server, port, log } = await serve(
        {
          'smtp.ini': `[main]\nnodes=0\n${setting}[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\nproxy=true\nproxy_trusted=127.0.0.1\n`,
          plugins: 'fixed_rdns\nrcpt_to.in_host_list\nkeep_received\n',
        },
        {
          'fixed_rdns.js': "exports.hook_lookup_rdns = function (next) { next(OK, 'rdns.test') }\n",
          'keep_received.js':
            'exports.hook_queue = function (next, connection) { globalThis.ghsaReceived = connection.transaction.header.get("Received"); globalThis.ghsaHelo = connection.results.get("helo"); next(OK) }\n',
        },
      )
      try {
        for (const name of [...names, 'evil)NOTE-INJECTED(x']) {
          const c = await Client.connect(port)
          c.write('PROXY TCP4 192.0.2.79 127.0.0.1 5555 25\r\n')
          assert.match(await c.read(), /^220 /)
          if (setting !== 'invalid_helo=accept\n') {
            assert.match(await c.send(`HELO ${name}`), /^501 /, `${setting} ${name}`)
            c.close()
            continue
          }
          assert.match(await c.send(`HELO ${name}`), /^250 /, name)
          assert.match(await c.send('MAIL FROM:<x@client.test>'), /^250 /)
          assert.match(await c.send('RCPT TO:<bob@example.com>'), /^250 /)
          assert.match(await c.send('DATA'), /^354 /)
          c.write('Subject: scan\r\n\r\nbody\r\n.\r\n')
          assert.match(await c.read(), /^250 /)
          c.close()
          const received = (globalThis as { ghsaReceived?: string }).ghsaReceived ?? ''
          assert.ok(received.startsWith('from [192.0.2.79] (rdns.test '), received)
          assert.doesNotMatch(received, /NOTE-INJECTED|drucker|printer/)
          assert.deepEqual((globalThis as { ghsaHelo?: { fail: string[] } }).ghsaHelo?.fail, ['invalid_host'])
          assert.ok(
            (log as ReturnType<typeof recordSink>)
              .text()
              .includes(`ignoring invalid HELO name: ${JSON.stringify(name)}`),
          )
        }
      } finally {
        await server.close()
      }
    }
  })
})

describe('GHSA-g6rh-5h46-hgg6: recipients one transaction makes the server keep', () => {
  type Tally = {
    hooks: number
    txn?: { uuid: string; rcpt_to: unknown[]; results: { get_all(): object }; notes: object }
    ids?: Set<string>
    /** The session's notes and results, by size, at the first and the latest RCPT. */
    firstSession?: number[]
    session?: number[]
  }
  const tallied = () => (globalThis as { ghsaTally?: Tally }).ghsaTally as Tally
  // first in config/plugins: it sees every RCPT that reaches the plugins
  const tally = `exports.hook_rcpt = function (next, connection) {
  const t = (globalThis.ghsaTally ??= { hooks: 0 })
  t.hooks++
  t.txn = connection.transaction
  ;(t.ids ??= new Set()).add(t.txn.uuid)
  t.session = [Object.keys(connection.notes).length, JSON.stringify(connection.results.get_all()).length]
  t.firstSession ??= t.session
  next()
}
`
  const refuse = `exports.hook_rcpt = function (next, connection, params) {
  if (params[0].host === 'denied.test') return next(DENY)
  if (params[0].host === 'deferred.test') return next(DENYSOFT)
  next()
}
`
  const plugins = { plugins: 'ghsa_tally\nghsa_refuse\nrcpt_to.in_host_list\n' }
  const own = { 'ghsa_tally.js': tally, 'ghsa_refuse.js': refuse }
  /** What the transaction holds per recipient: its recipients, every results list entry and its notes. */
  function retained(txn: NonNullable<Tally['txn']>) {
    const lists = Object.values(txn.results.get_all()).flatMap((r) => Object.values(r).filter(Array.isArray))
    return { rcpts: txn.rcpt_to.length, results: lists.flat().length, notes: Object.keys(txn.notes).length }
  }

  it('GHSA-g6rh-5h46-hgg6: refuses recipients past max_recipients before a plugin sees them, on every listener', async () => {
    const { server, ports } = await serve(
      {
        ...plugins,
        'smtp.ini':
          '[main]\nnodes=0\nmax_recipients=3\n[listener:plain]\nhost=127.0.0.1\nport=0\ntls=none\n' +
          '[listener:starttls]\nhost=127.0.0.1\nport=0\ntls=starttls\n' +
          '[listener:implicit]\nhost=127.0.0.1\nport=0\ntls=implicit\n',
      },
      own,
    )
    const [plain, starttls, implicit] = ports as [number, number, number]
    const opened: [string, () => Promise<Client>][] = [
      ['plain', async () => Client.connect(plain)],
      [
        'starttls',
        async () => {
          const c = await Client.connect(starttls)
          await c.read()
          await c.send('EHLO client.test')
          assert.match(await c.send('STARTTLS'), /^220 /)
          await c.starttls()
          c.write('NOOP\r\n')
          return c
        },
      ],
      [
        'implicit',
        async () => {
          const socket = tls.connect({ host: '127.0.0.1', port: implicit, rejectUnauthorized: false })
          await new Promise((r) => socket.once('secureConnect', r))
          return new Client(socket)
        },
      ],
    ]
    try {
      for (const [name, open] of opened) {
        ;(globalThis as { ghsaTally?: Tally }).ghsaTally = { hooks: 0 }
        const c = await open()
        await c.read()
        await c.send('EHLO client.test')
        assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
        for (const to of ['a', 'b', 'c']) assert.match(await c.send(`RCPT TO:<${to}@example.com>`), /^250 2\.1\.5 /)
        const t = tallied()
        const txn = t.txn as NonNullable<Tally['txn']>
        const before = retained(txn)
        assert.equal(before.rcpts, 3)
        for (const to of ['d', 'e'])
          assert.equal(await c.send(`RCPT TO:<${to}@example.com>`), '452 4.5.3 Too many recipients')
        assert.equal(t.hooks, 3, name)
        assert.deepEqual(retained(txn), before, name)
        c.close()
      }
    } finally {
      await server.close()
    }
  })

  /** Pipelines `lines` and counts the replies by code and enhanced code; the client keeps no reply text. */
  async function pipeline(port: number, lines: string[]): Promise<Map<string, number>> {
    const socket = net.connect(port, '127.0.0.1')
    const counts = new Map<string, number>()
    let seen = 0
    let rest = ''
    socket.setEncoding('latin1')
    const done = new Promise<void>((resolve, reject) => {
      socket.on('data', (d: string) => {
        const parts = (rest + d).split('\r\n')
        rest = parts.pop() as string
        for (const line of parts) {
          if (line[3] !== ' ') continue
          const key = line.slice(0, 9)
          counts.set(key, (counts.get(key) ?? 0) + 1)
          // the banner, then one reply per line
          if (++seen === lines.length + 1) resolve()
        }
      })
      socket.once('error', reject)
      socket.once('close', () => reject(new Error(`closed after ${seen} replies`)))
    })
    socket.write(`${lines.join('\r\n')}\r\n`)
    try {
      await done
    } finally {
      socket.destroy()
    }
    return counts
  }

  it('GHSA-g6rh-5h46-hgg6: refused recipients count toward max_recipients, so a RCPT flood leaves nothing behind', async () => {
    const { server, port } = await serve(
      { ...plugins, 'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n' },
      own,
    )
    ;(globalThis as { ghsaTally?: Tally }).ghsaTally = { hooks: 0 }
    // a plugin's 550 and 450, and a domain no plugin takes (a recipient the transaction has is accepted again)
    const kinds = ['x@denied.test', 'x@deferred.test', 'x@nowhere.test']
    const flood = Array.from({ length: 200_000 }, (_, i) => `RCPT TO:<${kinds[i % kinds.length]}>`)
    try {
      const replies = await pipeline(port, ['EHLO client.test', 'MAIL FROM:<x@attacker.test>', ...flood, 'RSET'])
      assert.equal(replies.get('452 4.5.3'), flood.length - 1000)
      const t = tallied()
      assert.equal(t.hooks, 1000)
      const txn = t.txn as NonNullable<Tally['txn']>
      const kept = retained(txn)
      assert.equal(kept.rcpts, 0)
      assert.ok(kept.results <= 1000, JSON.stringify(kept))
      const explained = await server.explain(txn.uuid as never)
      assert.ok(explained !== null && explained.decisions.length <= 1000, String(explained?.decisions.length))
    } finally {
      await server.close()
    }
  })

  it('GHSA-g6rh-5h46-hgg6: a flood of transactions leaves explain and the session no bigger', async () => {
    const { server, port } = await serve(
      { ...plugins, 'smtp.ini': '[main]\nnodes=0\nexplain_keep=20\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n' },
      own,
    )
    ;(globalThis as { ghsaTally?: Tally }).ghsaTally = { hooks: 0 }
    const txn = ['MAIL FROM:<x@attacker.test>', ...Array.from({ length: 100 }, (_, i) => `RCPT TO:<u${i}@example.com>`)]
    const lines = ['EHLO client.test', ...Array.from({ length: 60 }, () => [...txn, 'RSET']).flat()]
    try {
      const replies = await pipeline(port, lines)
      assert.equal(replies.get('250 2.1.5'), 60 * 100)
      const t = tallied()
      const ids = [...(t.ids as Set<string>)]
      assert.equal(ids.length, 60)
      let entries = 0
      for (const id of ids) {
        const e = await server.explain(id as never)
        entries += e === null ? 0 : e.decisions.length + e.changes.length
      }
      // each kept transaction holds an entry per recipient: explain_keep bounds the entries too
      assert.ok(entries > 0 && entries <= 20 * 50, String(entries))
      assert.notEqual(await server.explain(ids.at(-1) as never), null)
      assert.deepEqual(t.session, t.firstSession)
    } finally {
      await server.close()
    }
  })

  it('GHSA-g6rh-5h46-hgg6: repeated greetings with an invalid name add one helo result', async () => {
    const { server, port } = await serve(
      {
        plugins: 'ghsa_helo\nrcpt_to.in_host_list\n',
        'smtp.ini': '[main]\nnodes=0\ninvalid_helo=accept\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      },
      {
        'ghsa_helo.js':
          'exports.hook_mail = function (next, connection) { globalThis.ghsaHelo = connection.results.get("helo"); next() }\n',
      },
    )
    const greetings = Array.from({ length: 10_000 }, (_, i) => `${i % 2 ? 'HELO' : 'EHLO'} printer.123`)
    try {
      const replies = await pipeline(port, [...greetings, 'MAIL FROM:<x@client.test>'])
      assert.equal(replies.get('250 2.1.0'), 1)
      assert.deepEqual((globalThis as { ghsaHelo?: { fail: string[] } }).ghsaHelo?.fail, ['invalid_host'])
    } finally {
      await server.close()
    }
  })

  it('GHSA-g6rh-5h46-hgg6: LMTP-in refuses recipients past smtp.ini max_recipients', async () => {
    const s = await start(
      {
        services: ['store', 'smtp', 'deliver'],
        smtp: { main: { max_recipients: 3 } },
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        deliver: { 'listener:lmtp': { host: '127.0.0.1', port: 0 } },
      },
      {
        services: [
          {
            ref: directoryServiceRef,
            impl: memoryDirectory({
              principals: [{ name: 'alice', emails: ['alice@example.com'] }],
              domains: [{ name: 'example.com' }],
            }),
          },
        ],
      },
    )
    const c = await Client.connect(s.ports.lmtp ?? 0)
    try {
      await c.read()
      await c.send('LHLO client.test')
      assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
      const replies: string[] = []
      for (let i = 0; i < 5; i++) replies.push(await c.send('RCPT TO:<alice@example.com>'))
      assert.deepEqual(
        replies.map((r) => r.slice(0, 9)),
        ['250 2.1.5', '250 2.1.5', '250 2.1.5', '452 4.5.3', '452 4.5.3'],
      )
      assert.match(await c.send('DATA'), /^354 /)
      c.write('Subject: hi\r\n\r\nbody\r\n.\r\n')
      // one reply per recipient the transaction kept
      for (let i = 0; i < 3; i++) assert.match(await c.read(), /^250 /)
      assert.match(await c.send('NOOP'), /^250 2\.0\.0 OK$/)
    } finally {
      c.close()
      await s.stop()
    }
  })

  it('GHSA-g6rh-5h46-hgg6: max_recipients=0 takes any number of recipients, as the operator asked', async () => {
    const { server, port } = await serve(
      {
        ...plugins,
        'smtp.ini': '[main]\nnodes=0\nmax_recipients=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      },
      own,
    )
    ;(globalThis as { ghsaTally?: Tally }).ghsaTally = { hooks: 0 }
    const c = await Client.connect(port)
    try {
      await c.read()
      await c.send('EHLO client.test')
      assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
      for (let i = 0; i <= 1000; i++) assert.match(await c.send(`RCPT TO:<u${i}@example.com>`), /^250 /)
      assert.equal(retained(tallied().txn as NonNullable<Tally['txn']>).rcpts, 1001)
    } finally {
      c.close()
      await server.close()
    }
  })
})
