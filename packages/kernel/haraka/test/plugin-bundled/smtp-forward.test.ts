import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import type { Reply } from 'haraka/core'
import { closedPort, waitFor } from '@haraka/testing'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { Client, recordSink } from '../support.ts'
import { forwardSchema, routeFor } from '../../src/plugin-bundled/index.ts'

/** queue/smtp_forward through the real server: smtp_forward.ini in v3 form, scripted downstream SMTP peers. */
let root: string
const cfg = () => path.join(root, 'config')

async function serve(ini: string, plugins = ['queue/smtp_forward']) {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugins.join('\n')}\n`)
  fs.writeFileSync(path.join(cfg(), 'smtp_forward.ini'), ini)
  const log = recordSink()
  const server: Server = await createServer({
    config: { dir: cfg(), watch: false },
    log: { sinks: [log], level: 'info' },
  })
  const listeners = await server.listen()
  return { port: listeners[0]?.info.port ?? 0, log, stop: () => server.close() }
}

async function send(
  port: number,
  {
    ehlo = 'client.test',
    from = 'sender@remote.test',
    to = ['user@test.com'],
    body = 'Subject: fwd\r\n\r\nforward me\r\n',
  },
): Promise<string[]> {
  const c = await Client.connect(port)
  await c.read()
  const out = [await c.send(`EHLO ${ehlo}`), await c.send(`MAIL FROM:<${from}>`)]
  for (const t of to) out.push(await c.send(`RCPT TO:<${t}>`))
  if (out.slice(2).some((r) => r.startsWith('250')) && out[1]?.startsWith('250')) {
    out.push(await c.send('DATA'))
    c.write(`${body}.\r\n`)
    out.push(await c.read())
  }
  c.close()
  return out
}

const last = (r: string[]) => r[r.length - 1] as string
const sinks: Sink[] = []
async function sink(opts: Parameters<typeof startSink>[0] = {}) {
  const s = await startSink({ host: '127.0.0.1', ...opts })
  sinks.push(s)
  return s
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-fwd-'))
  fs.mkdirSync(cfg())
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.writeFileSync(path.join(cfg(), 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg(), 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(
    path.join(cfg(), 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
  // a v3 plugin that asks for another queue, and one that relays its clients
  fs.writeFileSync(
    path.join(root, 'plugins', 'wants_other.js'),
    "exports.hook_data = function (next, connection) { connection.transaction.notes.set('queue.wants', 'qmail-queue'); next() }\n",
  )
  fs.writeFileSync(
    path.join(root, 'plugins', 'relay_all.js'),
    'exports.hook_connect = function (next, connection) { connection.relaying = true; next() }\n',
  )
  process.env.HARAKA = root
})
after(async () => {
  for (const s of sinks) await s.close()
  delete process.env.HARAKA
  fs.rmSync(root, { recursive: true, force: true })
})

describe('queue/smtp_forward', () => {
  it('forwards at queue time and answers with the downstream reply; per-domain routes', async () => {
    const main = await sink({ onData: () => ({ code: 250, lines: ['downstream queued as A1'] }) })
    const other = await sink()
    const s = await serve(`host=127.0.0.1\nport=${main.port}\n[other.test]\nhost=127.0.0.1\nport=${other.port}\n`)
    try {
      assert.match(last(await send(s.port, {})), /^250 2\.0\.0 downstream queued as A1 \(\S+\)$/)
      assert.deepEqual([main.messages[0]?.from, main.messages[0]?.to], ['sender@remote.test', ['user@test.com']])
      assert.match(main.messages[0]?.body.toString() ?? '', /forward me/)
      assert.ok(main.commands.includes('1: DATA [pipelined]'), 'one recipient costs no extra round trip')
      await send(s.port, { to: ['x@other.test'], ehlo: 'relay.test' })
      assert.equal(other.messages.length, 0, 'other.test is not a local domain: refused at RCPT')
      assert.match(s.log.text(), /forwarding to 127\.0\.0\.1:\d+/)
    } finally {
      await s.stop()
    }
  })

  it('check_recipient accepts routed domains and defers a recipient on another route', async () => {
    const a = await sink()
    const b = await sink()
    const ini = `host=127.0.0.1\nport=${a.port}\ncheck_recipient=true\n[a.test]\nhost=127.0.0.1\nport=${a.port}\n[b.test]\nhost=127.0.0.1\nport=${b.port}\n`
    const s = await serve(ini)
    try {
      const r = await send(s.port, { to: ['one@a.test', 'two@b.test', 'three@a.test'] })
      assert.match(r[2] as string, /^250 /)
      assert.equal(r[3], '450 4.4.0 Split transaction, retry soon')
      assert.match(r[4] as string, /^250 /)
      assert.match(last(r), /^250 /)
      assert.deepEqual(a.messages.at(-1)?.to, ['one@a.test', 'three@a.test'])
      const solo = await send(s.port, { to: ['two@b.test'] })
      assert.match(last(solo), /^250 /)
      assert.deepEqual(b.messages.at(-1)?.to, ['two@b.test'])
    } finally {
      await s.stop()
    }
  })

  it('check_sender refuses a forwarded domain as sender unless the client relays', async () => {
    const a = await sink()
    const s = await serve(`host=127.0.0.1\nport=${a.port}\ncheck_sender=true\n[test.com]\n`)
    try {
      assert.equal((await send(s.port, { from: 'ceo@test.com' }))[1], '550 5.7.1 Spoofed MAIL FROM')
      assert.match((await send(s.port, { from: 'me@remote.test' }))[1] as string, /^250 /)
    } finally {
      await s.stop()
    }
  })

  it('GHSA-25q4-g995-m7rm: passes downstream refusals back: 5xx as a reject, 4xx as a tempfail, an unreachable host as 451 at once', async () => {
    const no = await sink({ onRcpt: () => ({ code: 550, enhanced: '5.1.1', lines: ['no such user here'] }) })
    const busy = await sink({ onData: () => ({ code: 452, enhanced: '4.3.1', lines: ['disk full'] }) })
    for (const [port, want] of [
      [no.port, '550 5.1.1 no such user here'],
      [busy.port, '452 4.3.1 disk full'],
      [await closedPort(), /^451 4\.4\.1 connect to 127\.0\.0\.1\[127\.0\.0\.1\]:\d+ failed/],
    ] as const) {
      const s = await serve(`host=127.0.0.1\nport=${port}\n`)
      try {
        const started = performance.now()
        const got = last(await send(s.port, {}))
        assert.ok(performance.now() - started < 5000, 'answered before the plugin timeout')
        if (typeof want === 'string') assert.equal(got, want)
        else assert.match(got, want)
      } finally {
        await s.stop()
      }
    }
  })

  it('delivers to nobody when the downstream refuses one of several recipients', async () => {
    const refusals: Record<string, Reply> = {
      'busy@test.com': { code: 450, enhanced: '4.2.1', lines: ['mailbox busy'] },
      'gone@test.com': { code: 550, enhanced: '5.1.1', lines: ['no such user'] },
    }
    const down = await sink({ onRcpt: (to) => refusals[to] })
    const s = await serve(`host=127.0.0.1\nport=${down.port}\n`)
    try {
      assert.equal(last(await send(s.port, { to: ['one@test.com', 'busy@test.com'] })), '450 4.2.1 mailbox busy')
      assert.equal(last(await send(s.port, { to: ['gone@test.com', 'one@test.com'] })), '550 5.1.1 no such user')
      assert.equal(down.messages.length, 0)
      assert.match(last(await send(s.port, { to: ['one@test.com', 'two@test.com'] })), /^250 /)
      assert.deepEqual(
        down.messages.map((m) => m.to),
        [['one@test.com', 'two@test.com']],
      )
    } finally {
      await s.stop()
    }
  })

  it('authenticates, sends one message per recipient, and uses STARTTLS when enable_tls', async () => {
    const a = await sink({ auth: { user: 'fwd', pass: 'secret' }, tls: { key: testCerts.key, cert: testCerts.cert } })
    const ini = `host=127.0.0.1\nport=${a.port}\nauth_type=plain\nauth_user=fwd\nauth_pass=secret\nenable_tls=true\none_message_per_rcpt=true\n`
    const s = await serve(ini)
    try {
      assert.match(last(await send(s.port, { to: ['one@test.com', 'two@test.com'] })), /^250 /)
      assert.deepEqual(
        a.messages.map((m) => [m.to, m.authUser, m.tls]),
        [
          [['one@test.com'], 'fwd', true],
          [['two@test.com'], 'fwd', true],
        ],
      )
    } finally {
      await s.stop()
    }
  })

  it('[tls] rejectUnauthorized refuses an unverified certificate; force_tls_hosts refuses plaintext', async () => {
    const self = await sink({ tls: { key: testCerts.selfKey, cert: testCerts.selfCert } })
    const plain = await sink()
    const s1 = await serve(`host=127.0.0.1\nport=${self.port}\nenable_tls=true\n[tls]\nrejectUnauthorized=true\n`)
    try {
      assert.equal(last(await send(s1.port, {})), '451 4.7.5 127.0.0.1: certificate not verified')
    } finally {
      await s1.stop()
    }
    const s2 = await serve(`host=127.0.0.1\nport=${plain.port}\n[tls]\nforce_tls_hosts[]=127.0.0.1\n`)
    try {
      assert.equal(last(await send(s2.port, {})), '451 4.7.4 127.0.0.1 does not offer STARTTLS')
      assert.equal(plain.messages.length, 0)
    } finally {
      await s2.stop()
    }
  })

  it('leaves mail to other queues: queue.wants, relaying without enable_outbound, no host', async () => {
    const a = await sink()
    const s = await serve(`host=127.0.0.1\nport=${a.port}\n`, ['wants_other', 'queue/smtp_forward'])
    try {
      assert.match(last(await send(s.port, {})), /^451 4\.3\.0 Queuing declined/)
      assert.equal(a.messages.length, 0)
    } finally {
      await s.stop()
    }
    const r = await serve(`host=127.0.0.1\nport=${a.port}\n`, ['relay_all', 'queue/smtp_forward'])
    try {
      assert.match(last(await send(r.port, { to: ['far@away.test'] })), /^250 2\.0\.0 Message Queued/)
      assert.equal(a.messages.length, 0)
    } finally {
      await r.stop()
    }
    const o = await serve(`host=127.0.0.1\nport=${a.port}\nenable_outbound=true\n`, ['relay_all', 'queue/smtp_forward'])
    try {
      assert.match(last(await send(o.port, { to: ['far@away.test'] })), /^250 /)
      assert.equal(a.messages.length, 1)
    } finally {
      await o.stop()
    }
  })
})

describe('queue/smtp_forward tls= (v3 #3676)', () => {
  const tlsPeer = () => sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
  async function forwardVia(ini: string) {
    const s = await serve(ini)
    try {
      return last(await send(s.port, {}))
    } finally {
      await s.stop()
    }
  }

  it('none, opportunistic, required, verified; tls wins over enable_tls', async () => {
    const plain = await sink()
    const peer = await tlsPeer()
    const at = (p: Sink) => `host=127.0.0.1\nport=${p.port}\n`
    assert.equal(await forwardVia(`${at(plain)}tls=required\n`), '451 4.7.4 127.0.0.1 does not offer STARTTLS')
    assert.equal(plain.messages.length, 0)
    assert.match(await forwardVia(`${at(plain)}tls=opportunistic\n`), /^250 /)
    assert.match(await forwardVia(`${at(peer)}tls=Opportunistic\n`), /^250 /)
    assert.match(await forwardVia(`${at(peer)}tls=required\n`), /^250 /)
    assert.match(await forwardVia(`${at(peer)}tls=none\nenable_tls=true\n`), /^250 /)
    assert.deepEqual(
      peer.messages.map((m) => m.tls),
      [true, true, false],
    )
    assert.equal(await forwardVia(`${at(peer)}tls=verified\n`), '451 4.7.5 127.0.0.1: certificate not verified')
    assert.equal(peer.messages.length, 3)
  })

  it('unset tls is opportunistic, and AUTH goes in cleartext only with an explicit tls=none', async () => {
    const peer = await tlsPeer()
    const plainAuth = await sink({ auth: { user: 'fwd', pass: 'secret' } })
    const at = (p: Sink) => `host=127.0.0.1\nport=${p.port}\n`
    const creds = 'auth_user=fwd\nauth_pass=secret\n'
    assert.match(await forwardVia(at(peer)), /^250 /)
    assert.deepEqual(
      peer.messages.map((m) => m.tls),
      [true],
    )
    assert.equal(await forwardVia(`${at(plainAuth)}${creds}`), '451 4.7.4 AUTH refused: the session is not encrypted')
    assert.equal(plainAuth.messages.length, 0)
    assert.match(await forwardVia(`${at(plainAuth)}${creds}tls=none\n`), /^250 /)
    assert.deepEqual(
      plainAuth.messages.map((m) => [m.tls, m.authUser]),
      [[false, 'fwd']],
    )
  })

  it('a route section takes its own tls or enable_tls, else [main]', async () => {
    const plain = await sink()
    const peer = await tlsPeer()
    const ini = (route: string) =>
      `host=127.0.0.1\nport=${peer.port}\ntls=required\n[test.com]\nhost=127.0.0.1\nport=${plain.port}\n${route}`
    assert.equal(await forwardVia(ini('')), '451 4.7.4 127.0.0.1 does not offer STARTTLS')
    assert.match(await forwardVia(ini('enable_tls=true\n')), /^250 /)
    assert.match(await forwardVia(ini('tls=none\n')), /^250 /)
    assert.equal(plain.messages.length, 2)
  })

  it('[tls] force_tls_hosts raises a host to verified, no_tls_hosts (name, address or CIDR) lowers it to none', async () => {
    const peer = await tlsPeer()
    const at = `host=127.0.0.1\nport=${peer.port}\n`
    assert.equal(
      await forwardVia(`${at}[tls]\nforce_tls_hosts[]=127.0.0.1\n`),
      '451 4.7.5 127.0.0.1: certificate not verified',
    )
    assert.equal(
      await forwardVia(`${at}tls=required\n[tls]\nno_tls_hosts[]=127.0.0.0/8\nforce_tls_hosts[]=127.0.0.1\n`),
      '451 4.7.5 127.0.0.1: certificate not verified',
    )
    assert.match(await forwardVia(`${at}tls=required\n[tls]\nno_tls_hosts[]=127.0.0.0/8\n`), /^250 /)
    assert.deepEqual(
      peer.messages.map((m) => m.tls),
      [false],
    )
  })
})

describe('queue/smtp_forward, more v3 cases', () => {
  it('names the transaction id once in the 250 to relayed mail: outbound queue and smtp_forward', async () => {
    const a = await sink()
    const once = (reply: string) => {
      const id = /\(([^()\s]+)\)$/.exec(reply)?.[1] as string
      assert.ok(id, reply)
      assert.equal(reply.split(id).length - 1, 1, reply)
    }
    const queued = await serve(`host=127.0.0.1\nport=${a.port}\n`, ['relay_all', 'queue/smtp_forward'])
    try {
      const reply = last(await send(queued.port, { to: ['far@away.test'] }))
      assert.match(reply, /^250 2\.0\.0 Message Queued \(\S+\)$/)
      once(reply)
    } finally {
      await queued.stop()
    }
    const forwarded = await serve(`host=127.0.0.1\nport=${a.port}\nenable_outbound=true\n`, [
      'relay_all',
      'queue/smtp_forward',
    ])
    try {
      const reply = last(await send(forwarded.port, { to: ['far@away.test'] }))
      assert.match(reply, /^250 2\.0\.0 queued as \S+ \(\S+\)$/)
      once(reply)
    } finally {
      await forwarded.stop()
    }
  })

  it('accepts any recipient from a relaying local sender; null senders skip check_sender', async () => {
    const a = await sink()
    const ini = `host=127.0.0.1\nport=${a.port}\ncheck_sender=true\ncheck_recipient=true\nenable_outbound=true\n[test.com]\n`
    const s = await serve(ini, ['relay_all', 'queue/smtp_forward'])
    try {
      assert.match(last(await send(s.port, { from: 'me@test.com', to: ['far@away.test'] })), /^250 /)
      assert.deepEqual(a.messages.at(-1)?.to, ['far@away.test'])
      assert.match((await send(s.port, { from: '' }))[1] as string, /^250 /)
    } finally {
      await s.stop()
    }
  })

  it('sends in plaintext when STARTTLS is not offered or the host is in no_tls_hosts; per-domain enable_outbound', async () => {
    const plain = await sink()
    const tlsPeer = await sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    const ini = `host=127.0.0.1\nport=${plain.port}\nenable_tls=true\n[far.test]\nhost=localhost\nport=${tlsPeer.port}\nenable_outbound=true\nenable_tls=true\n[tls]\nno_tls_hosts=localhost\nminVersion=TLSv1.2\n`
    const s = await serve(ini, ['relay_all', 'queue/smtp_forward'])
    try {
      assert.match(last(await send(s.port, { to: ['far@far.test'] })), /^250 /)
      assert.equal(tlsPeer.messages.at(-1)?.tls, false)
      assert.match(last(await send(s.port, { to: ['x@elsewhere.test'] })), /^250 2\.0\.0 Message Queued/)
    } finally {
      await s.stop()
    }
    const s2 = await serve(`host=127.0.0.1\nport=${plain.port}\nenable_tls=true\n`)
    try {
      assert.match(last(await send(s2.port, {})), /^250 /)
      assert.equal(plain.messages.at(-1)?.tls, false)
    } finally {
      await s2.stop()
    }
  })
})

describe('queue/smtp_forward, fall-through', () => {
  it('leaves unrouted recipients to other plugins and does nothing without a host', async () => {
    const a = await sink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, lines: ['plain refusal'] } : undefined),
      onData: () => ({ code: 451, lines: ['try later'] }),
    })
    const s = await serve(`host=127.0.0.1\nport=${a.port}\ncheck_recipient=true\n[routed.test]\n`)
    try {
      assert.equal(
        (await send(s.port, { to: ['x@nowhere.test'] }))[2],
        '550 5.7.1 I cannot deliver mail for <x@nowhere.test>',
      )
      assert.equal(last(await send(s.port, { to: ['bad@routed.test'] })), '550 5.0.0 plain refusal')
      assert.equal(last(await send(s.port, { to: ['good@routed.test'] })), '451 4.4.0 try later')
    } finally {
      await s.stop()
    }
    const none = await serve('check_recipient=false\n')
    try {
      assert.match(last(await send(none.port, {})), /^451 4\.3\.0 Queuing declined/)
    } finally {
      await none.stop()
    }
  })
})

describe('queue/smtp_forward routes for outbound (get_mx)', () => {
  it('relayed mail it leaves to outbound goes to the route of its domain, with that route auth', async () => {
    const routed = await sink({ auth: { user: 'fwd', pass: 'pw' }, tls: { key: testCerts.key, cert: testCerts.cert } })
    const ini = `host=127.0.0.1\nport=1\n[routed.test]\nhost=127.0.0.1\nport=${routed.port}\nauth_user=fwd\nauth_pass=pw\n`
    fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\noutbound\n')
    try {
      const s = await serve(ini, ['relay_all', 'queue/smtp_forward'])
      try {
        assert.match(last(await send(s.port, { to: ['x@routed.test'] })), /^250 /)
        await waitFor(() => routed.messages.length > 0, 'delivery over the routed.test route')
        assert.deepEqual([routed.messages[0]?.to, routed.messages[0]?.authUser], [['x@routed.test'], 'fwd'])
      } finally {
        await s.stop()
      }
      const f = await serve(
        `${ini.replace('port=1\n', 'port=1\ndomain_selector=mail_from\n')}[remote.test]\nhost=127.0.0.1\nport=${routed.port}\n`,
        ['relay_all', 'queue/smtp_forward'],
      )
      try {
        assert.match(last(await send(f.port, { to: ['y@elsewhere.test'] })), /^250 /)
        await waitFor(() => routed.messages.length >= 2, 'delivery routed by the sender domain')
        assert.deepEqual(routed.messages[1]?.to, ['y@elsewhere.test'])
      } finally {
        await f.stop()
      }
    } finally {
      fs.rmSync(path.join(cfg(), 'services'))
    }
  })
})

describe('queue/smtp_forward route tls for outbound (v3 #3678)', () => {
  it("a route's tls becomes its MX's tls mode; a route without one leaves outbound's mode", async () => {
    const peer = await sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    const route = `host=127.0.0.1\nport=${peer.port}\n`
    const ini = `host=127.0.0.1\nport=1\n[plain.test]\n${route}tls=none\n[open.test]\n${route}[strict.test]\n${route}tls=verified\n`
    fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\noutbound\n')
    try {
      const s = await serve(ini, ['relay_all', 'queue/smtp_forward'])
      try {
        for (const to of ['x@plain.test', 'y@open.test', 'z@strict.test']) {
          assert.match(last(await send(s.port, { to: [to] })), /^250 /)
        }
        await waitFor(() => peer.messages.length >= 2, 'delivery over the plain.test and open.test routes')
        await waitFor(() => /TLS policy verify not met/.test(s.log.text()), 'strict.test deferred on its certificate')
        assert.deepEqual(peer.messages.map((m) => [m.to[0], m.tls]).sort(), [
          ['x@plain.test', false],
          ['y@open.test', true],
        ])
      } finally {
        await s.stop()
      }
    } finally {
      fs.rmSync(path.join(cfg(), 'services'))
    }
  })
})

describe('queue/smtp_forward and the other recipients of a message', () => {
  it('as in v3, the forward takes every recipient of the message, also one another plugin accepted', async () => {
    const a = await sink()
    const ini = `host=127.0.0.1\nport=${a.port}\ncheck_recipient=true\n[routed.test]\n`
    const s = await serve(ini, ['queue/smtp_forward'])
    try {
      const out = await send(s.port, { to: ['one@routed.test', 'local@test.com'] })
      assert.match(out[3] as string, /^250 /)
      assert.match(last(out), /^250 /)
      assert.deepEqual(a.messages.at(-1)?.to, ['one@routed.test', 'local@test.com'])
    } finally {
      await s.stop()
    }
  })
})

describe('smtp_forward.ini', () => {
  const parse = (ini: Record<string, Record<string, unknown>>) => {
    const r = forwardSchema['~standard'].validate(ini)
    if ('issues' in r && r.issues) throw new Error(r.issues[0]?.message)
    return (r as { value: Parameters<typeof routeFor>[0] }).value
  }
  const addr = (a: string) =>
    ({ address: a, host: a.split('@')[1] ?? null, user: a.split('@')[0], isNull: () => a === '' }) as never

  it('reads v3 defaults, booleans and per-domain sections', () => {
    const c = parse({ main: { host: 'h', enable_tls: 'true', port: '2525' }, 'Example.COM': { host: 'e', port: '26' } })
    assert.equal(c.main.tls, 'opportunistic')
    assert.equal(c.main.port, 2525)
    assert.deepEqual(c.routes.get('example.com'), {
      host: 'e',
      port: 26,
      enable_outbound: false,
      auth_user: '',
      auth_pass: '',
    })
    assert.equal(c.tls.rejectUnauthorized, false)
    assert.throws(() => parse({ main: { port: '99999' } }), /bad port/)
    assert.throws(() => parse({ main: { port: '0' } }), /bad port/)
    assert.equal(parse({}).main.tls, 'opportunistic')
    const t = parse({ main: { enable_tls: 'false' }, 'a.test': { tls: 'Required', enable_tls: 'true' } })
    assert.deepEqual([t.main.tls, t.routes.get('a.test')?.tls], ['none', 'required'])
    assert.throws(() => parse({ 'a.test': { tls: 'requierd' } }), /bad tls=requierd in \[a.test\]/)
    assert.equal(parse({}).main.port, 25)
    assert.equal(parse(undefined as never).main.host, '')
  })

  it('picks routes by first recipient, or by sender address then domain with domain_selector=mail_from', () => {
    const c = parse({
      main: { host: 'm' },
      'a.test': { host: 'a' },
      'boss@b.test': { host: 'boss' },
      'b.test': { host: 'b' },
    })
    assert.equal(routeFor(c, null, [addr('x@a.test')]).host, 'a')
    assert.equal(routeFor(c, null, []).host, 'm')
    const f = parse({
      main: { host: 'm', domain_selector: 'mail_from' },
      'boss@b.test': { host: 'boss' },
      'b.test': { host: 'b' },
    })
    assert.equal(routeFor(f, addr('boss@b.test'), []).host, 'boss')
    assert.equal(routeFor(f, addr('other@b.test'), []).host, 'b')
    assert.equal(routeFor(f, addr('x@c.test'), []).host, 'm')
    assert.equal(routeFor(f, null, []).host, 'm')
    assert.equal(routeFor(f, addr(''), []).host, 'm')
  })
})
