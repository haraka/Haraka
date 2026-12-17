import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, AuthIdentity, DomainName, PrincipalId } from '#core'
import { type DirectoryBackend, directoryServiceRef, type SaslService, saslServiceRef } from 'haraka-suite/auth'
import { banServiceRef } from '#ban'
import { definePlugin, disconnect, reject } from 'haraka'
import { Client, memoryQueue, recordSink, type Started, start, tlsCert, tlsKey } from './support.ts'

const identity = (username: string): AuthIdentity => ({
  principal: username as PrincipalId,
  account: username as AccountId,
  username,
  authzid: null,
  mechanism: 'PLAIN',
  credential: 'password',
  tenant: null,
  domain: null,
})

/** PLAIN (RFC 4616) against one password, for the session's AUTH path. */
const sasl: SaslService = {
  mechanisms: (ctx) => (ctx.tls ? ['PLAIN', 'LOGIN'] : ['PLAIN']),
  start(mechanism) {
    if (mechanism === 'BROKEN') {
      return {
        step: async () => {
          throw new Error('backend down')
        },
        abort: () => undefined,
      }
    }
    if (mechanism === 'FINAL') {
      return {
        step: async () => ({ type: 'success', identity: identity('final'), data: Buffer.from('v=server-final') }),
        abort: () => undefined,
      }
    }
    if (mechanism !== 'PLAIN') return null
    return {
      async step(response) {
        if (response === null) return { type: 'challenge', data: new Uint8Array(0) }
        const [, user, pass] = Buffer.from(response).toString().split('\0')
        if (user === 'temp') return { type: 'failure', reason: 'temporary' }
        if (pass !== 'secret') return { type: 'failure', reason: 'bad-credentials' }
        return { type: 'success', identity: identity(user as string) }
      },
      abort: () => undefined,
    }
  },
  verifyPassword: async () => ({ ok: false, reason: 'bad-credentials' }),
}

const users = new Set(['alice@local.test', 'list@local.test', 'postmaster@local.test'])
let firstDomain: DomainName | null = 'local.test' as DomainName
const directory: DirectoryBackend = {
  firstDomain: async () => firstDomain,
  name: 'memory',
  capabilities: { write: false, scram: false, appPasswords: false, groups: false },
  principal: async () => null,
  lookup: async () => null,
  resolveAddress: async (a) => (users.has(a) ? { type: 'alias', targets: [a] } : { type: 'unknown' }),
  domain: async (name) =>
    name === 'local.test'
      ? { name: name as DomainName, tenant: null, kind: 'local' }
      : name === 'relay.test'
        ? { name: name as DomainName, tenant: null, kind: 'relay' }
        : null,
  verifyPassword: async () => ({ ok: false }),
}

const authPolicy = definePlugin({
  name: 'auth_policy',
  hooks: { auth: (_ctx, id) => (id.username === 'banned' ? reject(535, '5.7.8', 'account disabled') : undefined) },
})

// a v3 relay ACL: the session relays without AUTH
const relayAcl = definePlugin({
  name: 'relay_acl',
  hooks: { ehlo: (ctx, host) => void (host === 'acl.test' && ctx.session.setRelaying(true)) },
})

// connect checks by client address, also for the client an XCLIENT names
const connectAcl = definePlugin({
  name: 'connect_acl',
  hooks: {
    connect: (ctx) =>
      ctx.remote.ip === '192.0.2.66'
        ? reject(554, '5.7.1', 'listed')
        : ctx.remote.ip === '192.0.2.67'
          ? reject(554, '5.7.1', 'go away', { disconnect: true })
          : ctx.remote.ip === '192.0.2.68'
            ? disconnect()
            : undefined,
  },
})

const b64 = (s: string) => Buffer.from(s).toString('base64')
const pem = (b: Buffer) => b.toString()

describe('submission, AUTH, STARTTLS, XCLIENT, relay rules', () => {
  let s: Started
  const queue = memoryQueue()
  before(async () => {
    s = await start(
      {
        smtp: {
          main: { host_list: '' },
          xclient: { hosts: '127.0.0.1' },
          'listener:mx': { host: '127.0.0.1', port: 0, tls: 'starttls', auth: 'optional' },
          // the sender rules have their own suite (sharing-submission.test.ts); this directory has no principals
          'listener:submission': {
            host: '127.0.0.1',
            port: 0,
            tls: 'starttls',
            auth: 'required',
            sender_check: false,
          },
        },
        tls: { main: { key: pem(tlsKey), cert: pem(tlsCert) } },
        plugins: ['auth_policy', 'relay_acl', 'connect_acl'],
      },
      {
        plugins: [authPolicy, relayAcl, connectAcl],
        queue,
        services: [
          { ref: saslServiceRef, impl: sasl },
          { ref: directoryServiceRef, impl: directory },
          {
            ref: banServiceRef,
            impl: {
              isBanned: async (ip: string) => ({
                banned: ip === '192.0.2.99',
                ...(ip === '192.0.2.99' && { reason: 'auth failures' }),
              }),
            },
          },
        ],
      },
    )
  })
  after(() => s.stop())
  const submission = () => s.server.listeners.find((l) => l.name === 'submission')?.port as number

  it('RCPT TO:<Postmaster> goes to postmaster@ the directory’s first domain, looked up at each RCPT (RFC 5321 §4.5.1)', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(await c.send('RCPT TO:<Postmaster>'), '250 2.1.5 <postmaster@local.test> OK')
    firstDomain = null
    assert.equal(await c.send('RCPT TO:<Postmaster>'), '250 2.1.5 <postmaster@mx.test> OK')
    users.delete('postmaster@local.test')
    firstDomain = 'local.test' as DomainName
    assert.equal(await c.send('RCPT TO:<Postmaster>'), '550 5.1.1 <postmaster@local.test> No such user here')
    users.add('postmaster@local.test')
    c.close()
  })

  it('relay rules: local users, unknown users, relay domains, foreign domains', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(await c.send('RCPT TO:<alice@local.test>'), '250 2.1.5 <alice@local.test> OK')
    assert.equal(await c.send('RCPT TO:<bob@local.test>'), '550 5.1.1 <bob@local.test> No such user here')
    assert.equal(await c.send('RCPT TO:<anyone@relay.test>'), '250 2.1.5 <anyone@relay.test> OK')
    assert.equal(await c.send('RCPT TO:<x@far.test>'), '550 5.7.1 I cannot deliver mail for <x@far.test>')
    await c.send('DATA')
    c.write('Subject: r\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 2\.0\.0 Message Queued/)
    const classes = [...queue.items.values()].map((x) => `${x.item.destination.class}:${x.item.destination.domain}`)
    assert.deepEqual(classes.sort(), ['local:local.test', 'remote:relay.test'])
    c.close()
  })

  it('queues ENVID with its xtext decoded, as the next hop and the DSN take it (RFC 3461 §4.4, §6.3)', async () => {
    queue.items.clear()
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    assert.match(await c.send('MAIL FROM:<a@b.test> RET=hdrs ENVID=a+2Bb+3Dc'), /^250 /)
    await c.send('RCPT TO:<alice@local.test>')
    await c.send('DATA')
    c.write('Subject: e\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 2\.0\.0 Message Queued/)
    c.close()
    const [entry] = queue.items.values()
    assert.deepEqual(entry?.item.dsn, { ret: 'HDRS', envid: 'a+b=c' })
  })

  it('no open relay through source routes, percent hacks, quoting, literals or a trailing dot', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    for (const rcpt of [
      '<@local.test:x@far.test>',
      '<x%far.test@local.test>',
      '<"x@far.test"@local.test>',
      '<x@far.test@local.test>',
      '<x@[127.0.0.1]>',
      '<x@far.test.>',
      '<x@LOCAL.TEST.far.test>',
      '<x!far.test@local.test>',
    ])
      assert.match(await c.send(`RCPT TO:${rcpt}`), /^5\d\d /, rcpt)
    c.close()
  })

  it('submission: a session a plugin made relaying sends without AUTH (RFC 6409 §4.3, v3)', async () => {
    const c = await Client.connect(submission())
    await c.read()
    await c.send('EHLO acl.test')
    assert.equal(await c.send('MAIL FROM:<x@acl.test>'), '250 2.1.0 <x@acl.test> OK')
    assert.equal(await c.send('RCPT TO:<x@far.test>'), '250 2.1.5 <x@far.test> OK')
    c.close()
  })

  it('submission: STARTTLS, then AUTH, then relaying anywhere', async () => {
    const c = await Client.connect(submission())
    await c.read()
    const ehlo = await c.send('EHLO c.test')
    assert.match(ehlo, /250-STARTTLS/)
    assert.match(ehlo, /250 AUTH PLAIN$/)
    assert.equal(await c.send('MAIL FROM:<alice@local.test>'), '530 5.7.0 Authentication required')
    assert.equal(await c.send('STARTTLS'), '220 2.0.0 Go ahead.')
    await c.starttls()
    const again = await c.send('EHLO c.test')
    assert.doesNotMatch(again, /STARTTLS/)
    assert.match(again, /AUTH PLAIN LOGIN/)
    assert.equal(await c.send('AUTH CRAM-MD5'), '504 5.5.4 Unrecognized authentication type')
    assert.equal(await c.send(`AUTH PLAIN ${b64('\0alice\0wrong')}`), '535 5.7.8 Authentication failed')
    assert.equal(await c.send(`AUTH PLAIN ${b64('\0temp\0x')}`), '454 4.7.0 Temporary authentication failure')
    assert.equal(await c.send('AUTH BROKEN'), '454 4.7.0 Temporary authentication failure')
    assert.equal(await c.send('AUTH PLAIN'), '334')
    assert.equal(await c.send('*'), '501 5.0.0 Authentication aborted')
    assert.equal(await c.send(`AUTH PLAIN ${b64('\0banned\0secret')}`), '535 5.7.8 account disabled')
    assert.equal(await c.send('AUTH FINAL'), `334 ${b64('v=server-final')}`)
    assert.equal(await c.send('junk'), '501 5.0.0 Authentication aborted')
    assert.equal(await c.send('AUTH FINAL'), `334 ${b64('v=server-final')}`)
    assert.equal(await c.send(''), '235 2.7.0 Authentication successful')
    await c.send('MAIL FROM:<alice@local.test>')
    assert.equal(await c.send('RCPT TO:<x@far.test>'), '250 2.1.5 <x@far.test> OK')
    await c.send('DATA')
    c.write('Subject: out\r\n\r\nb\r\n.\r\n')
    assert.match(await c.read(), /^250 /)
    const out = [...queue.items.values()].find((x) => x.item.destination.domain === 'far.test')
    assert.equal(out?.item.destination.class, 'remote')
    assert.equal(out?.item.origin.auth?.username, 'final')
    assert.match(out?.body.toString() ?? '', /with ESMTPSA id/)
    c.close()
  })

  it('a new AUTH never completes an exchange the engine left at its server-final 334', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    assert.equal(await c.send('AUTH FINAL'), `334 ${b64('v=server-final')}`)
    assert.equal(await c.send('x'.repeat(13_000)), '500 5.5.6 Authentication exchange line is too long')
    assert.equal(await c.send('AUTH PLAIN'), '334')
    assert.equal(await c.send(''), '535 5.7.8 Authentication failed')
    c.close()
  })

  it('refuses STARTTLS inside TLS and keeps the session (RFC 3207 §4.2)', async () => {
    const c = await Client.connect(submission())
    await c.read()
    await c.send('EHLO c.test')
    assert.equal(await c.send('STARTTLS'), '220 2.0.0 Go ahead.')
    await c.starttls()
    assert.doesNotMatch(await c.send('EHLO c.test'), /STARTTLS/)
    assert.equal(await c.send('STARTTLS'), '503 5.5.1 TLS already active')
    assert.equal(await c.send('NOOP'), '250 2.0.0 OK')
    c.close()
  })

  // v3 #3718: RFC 3207 §4.2 would discard the login, so TLS cannot start after one
  it('GHSA-m54g-2g8g-m4f3: refuses STARTTLS after AUTH', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    assert.equal(await c.send('AUTH FINAL'), `334 ${b64('v=server-final')}`)
    assert.equal(await c.send(''), '235 2.7.0 Authentication successful')
    assert.equal(await c.send('STARTTLS'), '503 5.5.1 STARTTLS not permitted after AUTH')
    await c.send('MAIL FROM:<a@b.test>')
    assert.match(await c.send('RCPT TO:<x@far.test>'), /^250 /)
    c.close()
  })

  it('a banned client gets 421 4.7.0 at connect', async () => {
    const c = s.server.inject('mx', { ip: '192.0.2.99', port: 1 })
    assert.match((await c.read()).toString(), /^421 mx\.test Too many failures/)
    await c.end()
  })

  it('XCLIENT from a trusted peer replaces the client and greets again', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO proxy.test')
    assert.equal(await c.send('XCLIENT ADDR=bad'), '501 5.5.4 XCLIENT bad address in ADDR')
    assert.match(
      await c.send('XCLIENT ADDR=192.0.2.9 PORT=4444 NAME=client.example HELO=real.helo LOGIN=u PROTO=ESMTP'),
      /^220 mx\.test /,
    )
    assert.match(await c.send('EHLO real.helo'), /Hello client\.example \[192\.0\.2\.9\]/)
    c.close()
  })

  it('XCLIENT drops the relaying and the login of the proxy’s own session (v3 xclient)', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO acl.test')
    assert.match(await c.send('XCLIENT ADDR=192.0.2.9 NAME=client.example'), /^220 mx\.test /)
    await c.send('EHLO client.example')
    await c.send('MAIL FROM:<a@b.test>')
    assert.equal(await c.send('RCPT TO:<x@far.test>'), '550 5.7.1 I cannot deliver mail for <x@far.test>')
    c.close()
    const authed = await Client.connect(s.port)
    await authed.read()
    await authed.send('EHLO proxy.test')
    assert.equal(await authed.send(`AUTH PLAIN ${b64('\0alice\0secret')}`), '235 2.7.0 Authentication successful')
    assert.match(await authed.send('XCLIENT ADDR=192.0.2.10 NAME=other.example'), /^220 /)
    await authed.send('EHLO other.example')
    await authed.send('MAIL FROM:<a@b.test>')
    assert.equal(await authed.send('RCPT TO:<x@far.test>'), '550 5.7.1 I cannot deliver mail for <x@far.test>')
    await authed.send('RSET')
    assert.equal(await authed.send(`AUTH PLAIN ${b64('\0bob\0secret')}`), '235 2.7.0 Authentication successful')
    authed.close()
  })

  it('XCLIENT runs the connect checks for the client it names', async () => {
    const refused = await Client.connect(s.port)
    await refused.read()
    assert.equal(await refused.send('XCLIENT ADDR=192.0.2.66 NAME=listed.example'), '554 5.7.1 listed')
    assert.equal(await refused.send('NOOP'), '503 5.5.1 listed')
    refused.close()
    for (const [ip, reply] of [
      ['192.0.2.67', '554 5.7.1 go away'],
      ['192.0.2.68', '421 4.3.2 Service closing transmission channel'],
    ] as const) {
      const c = await Client.connect(s.port)
      await c.read()
      assert.equal(await c.send(`XCLIENT ADDR=${ip} NAME=x.example`), reply)
      await c.closed
    }
    const rdns = await Client.connect(s.port)
    await rdns.read()
    assert.match(await rdns.send('XCLIENT ADDR=192.0.2.11'), /^220 /)
    assert.doesNotMatch(await rdns.send('EHLO c.test'), /Hello Unknown /)
    rdns.close()
  })
})

describe('in-memory injection, connect refusals and log ids', () => {
  const refuseConnect = definePlugin({
    name: 'refuse_connect',
    hooks: { connect: (ctx) => (ctx.remote.ip === '192.0.2.66' ? reject(554, '5.7.1', 'go away') : undefined) },
  })
  it('a refused greeting answers 503 to every command but QUIT (v3 LOOP); inject drives the real engine', async () => {
    const s = await start({ plugins: ['refuse_connect'] }, { plugins: [refuseConnect] })
    const conn = s.server.inject('mx', { ip: '192.0.2.66', port: 5000 })
    assert.match((await conn.read()).toString(), /^554 go away/)
    // RFC 5321 §3.1: after a 554 greeting, 503 to everything until QUIT (v3 #3705)
    conn.write('EHLO x\r\n')
    assert.match((await conn.read()).toString(), /^503 go away/)
    conn.write('QUIT\r\n')
    assert.match((await conn.read()).toString(), /^221 /)
    await conn.end()
    const ok = s.server.inject('mx')
    assert.match((await ok.read()).toString(), /^220 /)
    ok.write('EHLO x\r\nNOOP\r\n')
    assert.match((await ok.read()).toString(), /250 2\.0\.0 OK/)
    await ok.end()
    assert.throws(() => s.server.inject('nope'), /no listener named nope/)
    await s.stop()
  })

  it('every line logged during sessions carries its connection or transaction id (00 §3.2.14)', async () => {
    const sink = recordSink()
    const s = await start({}, { log: { sinks: [sink], level: 'debug' } })
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    await c.send('DATA')
    c.write('Subject: s\r\n\r\nb\r\n.\r\n')
    await c.read()
    await c.send('QUIT')
    await c.closed
    await s.stop()
    const ids = new Set<string>()
    for (const r of sink.records) {
      if (r.conn_id) ids.add(r.conn_id)
    }
    for (const r of sink.records) assert.ok(r.conn_id !== undefined || r.scope !== undefined, JSON.stringify(r))
    assert.equal(ids.size, 1)
    assert.ok(sink.records.some((r) => r.txn_id?.endsWith('.1') && /^message /.test(r.msg)))
  })
})

describe('QUIT pipelined after the end of data (GHSA-rp4q-8m6x-c43c, as in v3)', () => {
  /** A queue whose writes wait for `release`, so the client's next bytes arrive before the DATA reply. */
  const slowQueue = () => {
    const queue = memoryQueue()
    const enqueue = queue.enqueue.bind(queue)
    let release = () => {}
    const written = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = () => {}
    const writing = new Promise<void>((resolve) => {
      started = resolve
    })
    queue.enqueue = async (req) => {
      started()
      await written
      return enqueue(req)
    }
    return { queue, release, writing }
  }

  const session = async (send: (c: Client, slow: ReturnType<typeof slowQueue>) => Promise<void>) => {
    const slow = slowQueue()
    const s = await start({}, { queue: slow.queue })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RCPT TO:<x@example.com>')
      await c.send('DATA')
      const replies = [c.read(), c.read()]
      await send(c, slow)
      const [queued, refused] = await Promise.all(replies)
      assert.match(queued as string, /^250 2\.0\.0 Message Queued/)
      assert.match(refused as string, /^503 5\.5\.0 /)
      assert.match(await c.send('QUIT'), /^221 /)
      await c.closed
      assert.equal(slow.queue.items.size, 1)
    } finally {
      await s.stop()
    }
    assert.ok(s.log.records.some((r) => r.level === 'notice' && /pipelined after end of DATA.*: QUIT$/.test(r.msg)))
    assert.doesNotMatch(s.log.text(), /protocol error/)
    assert.match(s.log.text(), /disconnect .* errors=0 /)
  }

  it('refuses with a notice, not an error, when the body, terminator and QUIT come in one write', () =>
    session(async (c, slow) => {
      c.write('Subject: s\r\n\r\nb\r\n.\r\nQUIT\r\n')
      slow.release()
    }))

  it('refuses with a notice, not an error, when QUIT arrives while the queue write is slow', () =>
    session(async (c, slow) => {
      c.write('Subject: s\r\n\r\nb\r\n.\r\n')
      await slow.writing
      c.write('QUIT\r\n')
      await new Promise((resolve) => setTimeout(resolve, 50))
      slow.release()
    }))
})

describe('DATA or BDAT pipelined behind RCPTs that all failed (RFC 2920 §3.1, as in v3)', () => {
  const rejectRcpt = definePlugin({ name: 'reject_rcpt', hooks: { rcpt: () => reject(550, '5.1.1', 'no such user') } })

  const session = async (send: string, refused: RegExp, notice: RegExp) => {
    const s = await start({ plugins: ['reject_rcpt'] }, { plugins: [rejectRcpt] })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO c.test')
      const replies = [c.read(), c.read(), c.read()]
      c.write(`MAIL FROM:<a@b.test>\r\nRCPT TO:<x@example.com>\r\n${send}`)
      const [mail, rcpt, data] = await Promise.all(replies)
      assert.match(mail as string, /^250 /)
      assert.match(rcpt as string, /^550 5\.1\.1 /)
      assert.match(data as string, refused)
      assert.match(await c.send('QUIT'), /^221 /)
      await c.closed
    } finally {
      await s.stop()
    }
    assert.ok(s.log.records.some((r) => r.level === 'notice' && notice.test(r.msg)))
    assert.doesNotMatch(s.log.text(), /protocol error/)
    assert.match(s.log.text(), /disconnect .* errors=0 /)
  }

  it('answers DATA 554 with a notice, not an error', () =>
    session('DATA\r\n', /^554 5\.5\.1 No valid recipients/, /^DATA with no valid recipients$/))

  it('reads and discards a BDAT LAST chunk, answers 503 with a notice, not an error', () =>
    session(
      'BDAT 12 LAST\r\nSubject: x\r\n',
      /^503 5\.5\.1 RCPT required first/,
      /^BDAT 12 LAST with no valid recipients$/,
    ))
})
