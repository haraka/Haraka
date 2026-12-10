import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, describe, test } from 'node:test'
import { quickstart, type QuickstartResult } from '@haraka/bundle'
import { dnsServiceRef } from '@haraka/core'
import { selfSignedCertificate } from '@haraka/onboard'
import { dkimKey, signMessage } from '@haraka/outbound'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { GTUBE, type MilterBox, startRspamdMilter } from '../external/milter-blackbox.ts'
import { greylist, startPolicyServer } from '../external/policy-server.ts'
import { type Zone, zoneResolver } from '../outbound/fake-dns.ts'
import { type Sink, startSink } from '../outbound/sink.ts'

// The whole suite through real protocols: `haraka quickstart` writes an install into a temp dir, the server boots
// from it, and every check is a client talking to a listener. Run: node --test conformance/e2e/suite.test.ts
const DOMAIN = 'example.test'
const HOST = `mail.${DOMAIN}`
const ADMIN = { user: `admin@${DOMAIN}`, pass: 'admin-password-1' }
const BOB = { user: `bob@${DOMAIN}`, pass: 'bob-password-e2e-1' }
/** The internet client the MX hears over XCLIENT: SPF skips the loopback peer, a private address. */
const REMOTE_IP = '1.1.1.10'
/** The remote sender domain: SPF, DKIM and DMARC records for mail it sends to the MX from `REMOTE_IP`. */
const SENDER = 'sender.test'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-e2e-'))
const root = path.join(tmp, 'install')
let server: Server
let ca: string
let sink: Sink
let installed: QuickstartResult
const senderKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
const senderPem = senderKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

const port = (name: string) => {
  const l = server.listeners.find((x) => x.name === name)
  assert.ok(l, `listener ${name}`)
  return l.port
}

/** The records quickstart printed, as the resolver's zone, plus the remote sender's. */
function zoneOf(result: QuickstartResult): Zone {
  const zone: Record<string, { MX?: { priority: number; exchange: string }[]; TXT?: string[]; A?: string[] }> = {}
  for (const r of result.records) {
    const name = r.name.toLowerCase().replace(/\.$/, '')
    const entry = zone[name] ?? {}
    zone[name] = entry
    if (r.type === 'TXT') entry.TXT = [...(entry.TXT ?? []), r.value]
    if (r.type === 'A') entry.A = [...(entry.A ?? []), r.value]
    if (r.type === 'MX') {
      const [pref, exchange = ''] = r.value.split(/\s+/)
      entry.MX = [...(entry.MX ?? []), { priority: Number(pref), exchange: exchange.replace(/\.$/, '') }]
    }
  }
  const spki = senderKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  zone[SENDER] = { TXT: [`v=spf1 ip4:${REMOTE_IP} -all`] }
  zone[`s1._domainkey.${SENDER}`] = { TXT: [`v=DKIM1; k=rsa; p=${spki}`] }
  zone[`_dmarc.${SENDER}`] = { TXT: ['v=DMARC1; p=reject'] }
  return zone as Zone
}

/** An operator edit after quickstart: sets `key=value` in `[section]` of a config file. */
function setIni(file: string, section: string, key: string, value: string | number) {
  const p = path.join(root, 'config', file)
  const text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
  const header = `[${section}]`
  fs.writeFileSync(
    p,
    text.includes(header)
      ? text.replace(header, `${header}\n${key}=${value}`)
      : `${text}\n${header}\n${key}=${value}\n`,
  )
}

const bootServer = async () => {
  server = await createServer({
    config: { dir: path.join(root, 'config') },
    log: { sinks: [{ format: 'json', write: () => {} }] },
    services: [{ ref: dnsServiceRef, impl: zoneResolver(zoneOf(installed)) }],
  })
  await server.listen()
}

before(async () => {
  sink = await startSink({
    onRcpt: (to) => (to.startsWith('nobody@') ? { code: 550, lines: ['5.1.1 no such user'] } : undefined),
  })
  installed = await quickstart(
    { domain: DOMAIN, dir: root, ports: 'ephemeral', ipv4: ['127.0.0.1'], password: ADMIN.pass },
    {
      certificate: (names) => selfSignedCertificate(names),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    },
  )
  ca = fs.readFileSync(path.join(root, 'config', 'tls_cert.pem'), 'utf8')
  // The internet stands in as one smart host (the sink); loopback is allowlisted from bans by default.
  setIni('outbound.ini', 'relay', 'host', '127.0.0.1')
  setIni('outbound.ini', 'relay', 'port', sink.port)
  setIni('ban.ini', 'main', 'allowlist', '192.0.2.0/24')
  setIni('ban.ini', 'main', 'ip_threshold', 3)
  setIni('smtp.ini', 'xclient', 'hosts', '127.0.0.1')
  await bootServer()
})
after(async () => {
  await server?.close()
  await sink?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A line client for SMTP and IMAP: plain or implicit TLS, with an in-place STARTTLS upgrade. */
class LineClient {
  private buf = ''
  private closed = false
  private socket: net.Socket
  private constructor(socket: net.Socket) {
    this.socket = socket
    this.listen()
  }

  static async connect(p: number, implicitTls = false): Promise<LineClient> {
    const socket = implicitTls
      ? tls.connect({ host: '127.0.0.1', port: p, ca, servername: HOST })
      : net.connect({ host: '127.0.0.1', port: p })
    await new Promise<void>((resolve, reject) => {
      socket.once(implicitTls ? 'secureConnect' : 'connect', () => resolve())
      socket.once('error', reject)
    })
    return new LineClient(socket)
  }

  private listen() {
    this.socket.setEncoding('utf8')
    this.socket.on('data', (d: string) => {
      this.buf += d
    })
    this.socket.on('close', () => {
      this.closed = true
    })
    this.socket.on('error', () => {})
  }

  write(data: string) {
    this.socket.write(data)
  }

  send(line: string) {
    this.socket.write(`${line}\r\n`)
  }

  async until(re: RegExp, ms = 15_000): Promise<string> {
    const end = Date.now() + ms
    for (;;) {
      const m = re.exec(this.buf)
      if (m) {
        const text = this.buf.slice(0, m.index + m[0].length)
        this.buf = this.buf.slice(m.index + m[0].length)
        return text
      }
      if (this.closed || Date.now() > end) throw new Error(`waiting for ${re}; got ${JSON.stringify(this.buf)}`)
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  async smtp(line: string | null): Promise<string> {
    if (line !== null) this.send(line)
    return this.until(/^\d{3} .*\r\n/m)
  }

  async imap(tag: string, command: string): Promise<string> {
    this.send(`${tag} ${command}`)
    return this.until(new RegExp(`^${tag} (OK|NO|BAD)[^\\r]*\\r\\n`, 'm'))
  }

  async starttls(): Promise<void> {
    this.socket.removeAllListeners('data')
    const secure = tls.connect({ socket: this.socket, ca, servername: HOST })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve())
      secure.once('error', reject)
    })
    this.socket = secure
    this.buf = ''
    this.listen()
  }

  close() {
    this.socket.destroy()
  }
}

function request(
  method: string,
  p: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: server.http?.port,
        method,
        path: p,
        ca,
        servername: HOST,
        headers: { host: HOST, ...headers },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          text += c
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

const basic = `Basic ${Buffer.from(`${ADMIN.user}:${ADMIN.pass}`).toString('base64')}`

async function eventually<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v !== null && v !== undefined && v !== false) return v
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out: ${what}`)
}

interface Mail {
  readonly from: string
  readonly to: readonly string[]
  readonly subject: string
  readonly headers?: string
  readonly body?: string
}

const rfc5322 = (m: Mail) =>
  `From: <${m.from}>\r\nTo: ${m.to.map((t) => `<${t}>`).join(', ')}\r\nSubject: ${m.subject}\r\n` +
  `Message-ID: <${Math.random().toString(36).slice(2)}@e2e.test>\r\nDate: ${new Date().toUTCString()}\r\n` +
  `${m.headers ?? ''}\r\n${m.body ?? 'hello from the e2e suite'}\r\n`

/** One SMTP transaction; returns the end-of-data reply. `auth` = submission with STARTTLS + AUTH PLAIN. */
async function smtpSend(
  listener: string,
  mail: Mail,
  opts: { auth?: { user: string; pass: string }; raw?: string } = {},
): Promise<string> {
  const c = await LineClient.connect(port(listener))
  try {
    assert.match(await c.smtp(null), /^220 /m)
    assert.match(await c.smtp('EHLO client.test'), /STARTTLS/)
    assert.match(await c.smtp('STARTTLS'), /^220 /m)
    await c.starttls()
    await c.smtp('EHLO client.test')
    if (listener === 'mx') {
      assert.match(await c.smtp(`XCLIENT ADDR=${REMOTE_IP}`), /^220 /m)
      await c.smtp('EHLO client.test')
    }
    if (opts.auth) {
      const plain = Buffer.from(`\0${opts.auth.user}\0${opts.auth.pass}`).toString('base64')
      assert.match(await c.smtp(`AUTH PLAIN ${plain}`), /^235 /m)
    }
    assert.match(await c.smtp(`MAIL FROM:<${mail.from}>`), /^250 /m)
    for (const to of mail.to) assert.match(await c.smtp(`RCPT TO:<${to}>`), /^250 /m, to)
    assert.match(await c.smtp('DATA'), /^354 /m)
    c.write(`${(opts.raw ?? rfc5322(mail)).replace(/\r\n$/, '')}\r\n.\r\n`)
    const reply = await c.smtp(null)
    await c.smtp('QUIT')
    return reply
  } finally {
    c.close()
  }
}

const submit = (subject: string) =>
  smtpSend('submission', { from: ADMIN.user, to: [`postmaster@${DOMAIN}`], subject }, { auth: ADMIN }).then((r) =>
    assert.match(r, /^250 /m),
  )

async function imapLogin(user = ADMIN): Promise<LineClient> {
  const imap = await LineClient.connect(port('imaps'), true)
  await imap.until(/^\* OK.*\r\n/m)
  assert.match(await imap.imap('l', `LOGIN ${user.user} ${user.pass}`), /^l OK/m)
  return imap
}

/** UIDs in `mailbox` that SEARCH finds, once at least one does. */
async function imapFind(user: { user: string; pass: string }, mailbox: string, criteria: string): Promise<number[]> {
  const imap = await imapLogin(user)
  try {
    return await eventually(`${mailbox}: UID SEARCH ${criteria}`, async () => {
      await imap.imap('s', `EXAMINE ${mailbox}`)
      const r = await imap.imap('u', `UID SEARCH ${criteria}`)
      const uids = (/^\* SEARCH ([\d ]+)\r\n/m.exec(r)?.[1] ?? '').trim()
      return uids ? uids.split(' ').map(Number) : null
    })
  } finally {
    imap.close()
  }
}

async function imapFetch(user: { user: string; pass: string }, mailbox: string, uid: number): Promise<string> {
  const imap = await imapLogin(user)
  try {
    await imap.imap('s', `EXAMINE ${mailbox}`)
    return await imap.imap('f', `UID FETCH ${uid} BODY.PEEK[]`)
  } finally {
    imap.close()
  }
}

/** An open JMAP EventSource stream (RFC 8620 §7.3); `text()` is everything received so far. */
async function eventSource(user: { user: string; pass: string }) {
  const s = await jmapSession(user)
  const url = new URL(
    s.eventSourceUrl.replace('{types}', '*').replace('{closeafter}', 'no').replace('{ping}', '0'),
    `https://${HOST}`,
  )
  let text = ''
  const req = https.request({
    host: '127.0.0.1',
    port: server.http?.port,
    path: `${url.pathname}${url.search}`,
    ca,
    servername: HOST,
    headers: { host: HOST, authorization: basicOf(user), accept: 'text/event-stream' },
  })
  const status = await new Promise<number>((resolve, reject) => {
    req.on('response', (res) => {
      res.setEncoding('utf8')
      res.on('data', (c: string) => {
        text += c
      })
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
  return { status, text: () => text, close: () => req.destroy() }
}

const sinkMessages = (match: (m: Sink['messages'][number]) => boolean, n = 1) =>
  eventually(`${n} sink message(s)`, async () => {
    const found = sink.messages.filter(match)
    return found.length >= n ? found : null
  })

const basicOf = (u: { user: string; pass: string }) => `Basic ${Buffer.from(`${u.user}:${u.pass}`).toString('base64')}`

interface JmapSession {
  readonly accountId: string
  readonly apiUrl: string
  readonly eventSourceUrl: string
}

async function jmapSession(user: { user: string; pass: string }): Promise<JmapSession> {
  const r = await request('GET', '/.well-known/jmap', { authorization: basicOf(user) })
  assert.equal(r.status, 200, r.body)
  const s = JSON.parse(r.body) as {
    primaryAccounts: Record<string, string>
    apiUrl: string
    eventSourceUrl: string
  }
  return {
    accountId: s.primaryAccounts['urn:ietf:params:jmap:mail'] as string,
    apiUrl: new URL(s.apiUrl, `https://${HOST}`).pathname,
    eventSourceUrl: s.eventSourceUrl,
  }
}

type Invocation = [string, Record<string, unknown>, string]

async function jmap(user: { user: string; pass: string }, calls: Invocation[]): Promise<Invocation[]> {
  const s = await jmapSession(user)
  const r = await request(
    'POST',
    s.apiUrl,
    { authorization: basicOf(user), 'content-type': 'application/json' },
    JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
      methodCalls: calls.map(([m, args, id]) => [m, { accountId: s.accountId, ...args }, id]),
    }),
  )
  assert.equal(r.status, 200, r.body)
  return (JSON.parse(r.body) as { methodResponses: Invocation[] }).methodResponses
}

describe('the quickstart install, end to end', () => {
  test('submission without AUTH is refused', async () => {
    const c = await LineClient.connect(port('submission'))
    await c.smtp(null)
    await c.smtp('EHLO client.test')
    assert.match(await c.smtp(`MAIL FROM:<${ADMIN.user}>`), /^5\d\d /m)
    c.close()
  })

  test('SMTP submission (STARTTLS + AUTH PLAIN) → local delivery → IMAP SEARCH BODY and IDLE', async () => {
    const imap = await LineClient.connect(port('imaps'), true)
    await imap.until(/^\* OK.*\r\n/m)
    assert.match(await imap.imap('a', `LOGIN ${ADMIN.user} ${ADMIN.pass}`), /^a OK/m)
    assert.match(await imap.imap('b', 'SELECT INBOX'), /^b OK/m)
    imap.send('i IDLE')
    await imap.until(/^\+ .*\r\n/m)
    await submit('e2e first message')
    await imap.until(/^\* \d+ EXISTS\r\n/m)
    imap.send('DONE')
    await imap.until(/^i OK.*\r\n/m)
    const found = await eventually('SEARCH BODY finds the message', async () => {
      const r = await imap.imap('s', 'SEARCH BODY "e2e suite"')
      return /^\* SEARCH \d/m.test(r)
    })
    assert.ok(found)
    imap.close()
  })

  test('JMAP: Email/query finds the delivered message', async () => {
    const session = await request('GET', '/.well-known/jmap', { authorization: basic })
    assert.equal(session.status, 200, session.body)
    const s = JSON.parse(session.body) as { primaryAccounts: Record<string, string>; apiUrl: string }
    const accountId = s.primaryAccounts['urn:ietf:params:jmap:mail'] as string
    const api = new URL(s.apiUrl, `https://${HOST}`).pathname
    const r = await request(
      'POST',
      api,
      { authorization: basic, 'content-type': 'application/json' },
      JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [['Email/query', { accountId, filter: { subject: 'e2e first message' } }, 'q']],
      }),
    )
    assert.equal(r.status, 200, r.body)
    const ids = (JSON.parse(r.body) as { methodResponses: [string, { ids: string[] }][] }).methodResponses[0]?.[1].ids
    assert.equal(ids?.length, 1)
  })

  test('autoconfig XML names the IMAP and SMTP hosts', async () => {
    const r = await request('GET', `/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(ADMIN.user)}`)
    assert.equal(r.status, 200)
    assert.match(r.body, /<incomingServer type="imap">/)
    assert.match(r.body, /<outgoingServer type="smtp">/)
    assert.match(r.body, new RegExp(`<hostname>${HOST}</hostname>`))
  })

  test('queue inspection over /api/v1', async () => {
    const r = await request('GET', '/api/v1/queue', { authorization: basic })
    assert.equal(r.status, 200, r.body)
  })

  test('inbound MX: SPF, DKIM and DMARC pass and are recorded in Authentication-Results', async () => {
    const mail = { from: `friend@${SENDER}`, to: [ADMIN.user], subject: 'e2e signed inbound' }
    const message = Buffer.from(rfc5322(mail))
    const sigs = signMessage(message, [dkimKey(SENDER, 's1', senderPem)])
    const raw = `${sigs.map((sig) => `DKIM-Signature:${sig}\r\n`).join('')}${message}`
    assert.match(await smtpSend('mx', mail, { raw }), /^250 /m)
    const [uid] = await imapFind(ADMIN, 'INBOX', 'SUBJECT "e2e signed inbound"')
    const fetched = await imapFetch(ADMIN, 'INBOX', uid as number)
    const ar = /^Authentication-Results:[^\r]*(\r\n[ \t][^\r]*)*/im.exec(fetched)?.[0] ?? ''
    assert.match(ar, new RegExp(HOST.replace(/\./g, '\\.')))
    assert.match(ar, /spf=pass/)
    assert.match(ar, /dkim=pass/)
    assert.match(ar, /dmarc=pass/)
  })

  test('POP3 over implicit TLS: USER/PASS, STAT, RETR', async () => {
    const pop = await LineClient.connect(port('pop3s'), true)
    try {
      await pop.until(/^\+OK.*\r\n/m)
      pop.send(`USER ${ADMIN.user}`)
      await pop.until(/^\+OK.*\r\n/m)
      pop.send(`PASS ${ADMIN.pass}`)
      assert.match(await pop.until(/^[+-](OK|ERR).*\r\n/m), /^\+OK/m)
      pop.send('STAT')
      const stat = await pop.until(/^[+-](OK|ERR).*\r\n/m)
      const count = Number(/^\+OK (\d+) /m.exec(stat)?.[1])
      assert.ok(count >= 1, stat)
      pop.send(`RETR ${count}`)
      assert.match(await pop.until(/\r\n\.\r\n/), /^\+OK[\s\S]*Subject: /m)
      pop.send('QUIT')
      await pop.until(/^\+OK.*\r\n/m)
    } finally {
      pop.close()
    }
  })

  test('outbound: submitted mail reaches the remote host DKIM-signed for the domain; the signature verifies', async () => {
    const reply = await smtpSend(
      'submission',
      { from: ADMIN.user, to: ['someone@remote.test'], subject: 'e2e outbound signed' },
      { auth: ADMIN },
    )
    assert.match(reply, /^250 /m)
    const [msg] = await sinkMessages((m) => m.body.toString().includes('e2e outbound signed'))
    assert.ok(msg)
    assert.deepEqual(msg.to, ['someone@remote.test'])
    const zone = zoneOf(installed)
    const resolver = async (name: string, type: string) => {
      const txt = zone[name.toLowerCase()]?.TXT
      if (type !== 'TXT' || !txt) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
      return txt.map((t) => [t])
    }
    const verified = await dkimVerify(msg.body, { resolver })
    assert.deepEqual(
      verified.results.map((x) => [x.signingDomain, x.status.result]),
      [[DOMAIN, 'pass']],
    )
  })

  test('bounce: a remote 550 comes back to the sender as a DSN in INBOX', async () => {
    const reply = await smtpSend(
      'submission',
      { from: ADMIN.user, to: ['nobody@remote.test'], subject: 'e2e will bounce' },
      { auth: ADMIN },
    )
    assert.match(reply, /^250 /m)
    const [uid] = await imapFind(ADMIN, 'INBOX', 'HEADER Content-Type "delivery-status"')
    const dsn = await imapFetch(ADMIN, 'INBOX', uid as number)
    assert.match(dsn, /Final-Recipient: rfc822; ?nobody@remote\.test/i)
    assert.match(dsn, /Action: failed/i)
    assert.match(dsn, /Status: 5\.\d\.\d/)
  })
  test('ManageSieve: upload and activate a script; fileinto files, vacation answers once per sender', async () => {
    const script = [
      'require ["fileinto", "mailbox", "vacation"];',
      'if header :contains "subject" "e2e-sieve" { fileinto :create "Filed"; }',
      'vacation :days 1 :subject "Away" :addresses ["admin@example.test"] "I am away.";',
      '',
    ].join('\r\n')
    const ms = await LineClient.connect(port('managesieve'))
    const done = /^(OK|NO|BYE)[^\r]*\r\n/m
    try {
      assert.match(await ms.until(done), /"STARTTLS"/)
      ms.send('STARTTLS')
      assert.match(await ms.until(done), /^OK/m)
      await ms.starttls()
      assert.match(await ms.until(done), /"SASL" "[^"]*PLAIN/)
      ms.send(`AUTHENTICATE "PLAIN" "${Buffer.from(`\0${ADMIN.user}\0${ADMIN.pass}`).toString('base64')}"`)
      assert.match(await ms.until(done), /^OK/m)
      ms.send(`PUTSCRIPT "e2e" {${Buffer.byteLength(script)}+}\r\n${script}`)
      assert.match(await ms.until(done), /^OK/m)
      ms.send('SETACTIVE "e2e"')
      assert.match(await ms.until(done), /^OK/m)
      ms.send('LISTSCRIPTS')
      assert.match(await ms.until(done), /^"e2e" ACTIVE\r\n/m)

      for (const n of [1, 2]) {
        const mail = { from: `friend2@${SENDER}`, to: [ADMIN.user], subject: `e2e-sieve ${n}` }
        assert.match(await smtpSend('mx', mail), /^250 /m)
      }
      const filed = await eventually('both messages in Filed', async () => {
        const uids = await imapFind(ADMIN, 'Filed', 'SUBJECT "e2e-sieve"')
        return uids.length === 2 ? uids : null
      })
      assert.equal(filed.length, 2)
      const [reply] = await sinkMessages((m) => m.to.includes(`friend2@${SENDER}`))
      assert.match(String(reply?.body), /^Subject: Away/m)
      assert.match(String(reply?.body), /^Auto-Submitted: auto-replied/m)
      assert.equal(reply?.from, '')
      await new Promise((r) => setTimeout(r, 1500))
      assert.equal(sink.messages.filter((m) => m.to.includes(`friend2@${SENDER}`)).length, 1, 'one vacation reply')

      ms.send('SETACTIVE ""')
      assert.match(await ms.until(done), /^OK/m)
      ms.send('LOGOUT')
    } finally {
      ms.close()
    }
  })

  test('IMAP CONDSTORE and QRESYNC: a flag change and an expunge resync with VANISHED (EARLIER)', async () => {
    const a = await imapLogin()
    const b = await imapLogin()
    try {
      const sel = await a.imap('s', 'SELECT INBOX (CONDSTORE)')
      const validity = Number(/UIDVALIDITY (\d+)/.exec(sel)?.[1])
      const modseq = /HIGHESTMODSEQ (\d+)/.exec(sel)?.[1]
      assert.ok(validity && modseq, sel)
      const uids = await imapFind(ADMIN, 'INBOX', 'ALL')
      assert.ok(uids.length >= 2)
      const [first, second] = uids as [number, number]
      const stored = await a.imap('t', `UID STORE ${first} +FLAGS.SILENT (\\Flagged)`)
      assert.match(stored, /^t OK/m)
      assert.match(await a.imap('x', `UID STORE ${second} +FLAGS.SILENT (\\Deleted)`), /^x OK/m)
      assert.match(await a.imap('e', `UID EXPUNGE ${second}`), /^e OK/m)

      assert.match(await b.imap('n', 'ENABLE QRESYNC'), /ENABLED QRESYNC/)
      const resync = await b.imap('q', `SELECT INBOX (QRESYNC (${validity} ${modseq}))`)
      assert.match(resync, /^q OK/m)
      assert.match(resync, new RegExp(`^\\* VANISHED \\(EARLIER\\) [^\\r]*\\b${second}\\b`, 'm'))
      assert.match(resync, new RegExp(`^\\* \\d+ FETCH \\([^\\r]*UID ${first}[^\\r]*\\\\Flagged`, 'm'))
      const changed = await b.imap('c', `UID FETCH 1:* (FLAGS) (CHANGEDSINCE ${modseq})`)
      assert.match(changed, /MODSEQ \(\d+\)/)
    } finally {
      a.close()
      b.close()
    }
  })
  test('admin API adds a user; JMAP EmailSubmission sends to them; their EventSource push sees the change', async () => {
    const created = await request(
      'POST',
      '/api/v1/directory/principals',
      { authorization: basicOf(ADMIN), 'content-type': 'application/json' },
      JSON.stringify({ name: BOB.user, emails: [BOB.user], password: BOB.pass }),
    )
    assert.equal(created.status, 201, created.body)
    const push = await eventSource(BOB)
    try {
      assert.equal(push.status, 200)
      const [identities, mailboxes] = await jmap(ADMIN, [
        ['Identity/get', {}, 'i'],
        ['Mailbox/get', {}, 'm'],
      ])
      const identityId = ((identities?.[1].list ?? []) as { id: string }[])[0]?.id
      const drafts = ((mailboxes?.[1].list ?? []) as { id: string; role: string | null }[]).find(
        (m) => m.role === 'drafts',
      )
      assert.ok(identityId && drafts)
      const [emailSet, submission] = await jmap(ADMIN, [
        [
          'Email/set',
          {
            create: {
              d: {
                mailboxIds: { [drafts.id]: true },
                keywords: { $draft: true, $seen: true },
                from: [{ email: ADMIN.user }],
                to: [{ email: BOB.user }],
                subject: 'e2e jmap submission',
                bodyValues: { b: { value: 'Sent with EmailSubmission/set.' } },
                textBody: [{ partId: 'b', type: 'text/plain' }],
              },
            },
          },
          'e',
        ],
        ['EmailSubmission/set', { create: { s: { identityId, emailId: '#d' } } }, 's'],
      ])
      assert.ok((emailSet?.[1].created as Record<string, unknown>)?.d, JSON.stringify(emailSet))
      assert.ok((submission?.[1].created as Record<string, unknown>)?.s, JSON.stringify(submission))
      const ids = await eventually('bob receives it', async () => {
        const [q] = await jmap(BOB, [['Email/query', { filter: { subject: 'e2e jmap submission' } }, 'q']])
        const found = q?.[1].ids as string[]
        return found.length ? found : null
      })
      assert.equal(ids.length, 1)
      await eventually('a StateChange push for bob', async () =>
        /"@type":\s*"StateChange"[\s\S]*Email/.test(push.text()),
      )
    } finally {
      push.close()
    }
  })

  test('auto-ban: repeated failed logins ban the IP; the operator lifts the ban over /api/v1/bans', async () => {
    const tokenReply = await request(
      'POST',
      '/auth/token',
      { 'content-type': 'application/json' },
      JSON.stringify({ username: ADMIN.user, password: ADMIN.pass }),
    )
    assert.equal(tokenReply.status, 200, tokenReply.body)
    const bearer = `Bearer ${(JSON.parse(tokenReply.body) as { access_token: string }).access_token}`
    for (let i = 0; i < 3; i++) {
      const c = await LineClient.connect(port('imaps'), true)
      await c.until(/^\* (OK|BYE).*\r\n/m)
      await c.imap('l', `LOGIN ${BOB.user} wrong-password-${i}`).catch(() => '')
      c.close()
    }
    const banned = await eventually('the IP is banned', async () => {
      const c = await LineClient.connect(port('imaps'), true)
      const greeting = await c.until(/^\* (OK|BYE).*\r\n/m).catch((err: Error) => err.message)
      c.close()
      return /BYE/.test(greeting) ? greeting : null
    })
    assert.match(banned, /BYE/)
    const smtp = await LineClient.connect(port('submission'))
    assert.match(await smtp.smtp(null).catch((err: Error) => err.message), /^4\d\d /m)
    smtp.close()
    const list = await request('GET', '/api/v1/bans', { authorization: bearer })
    assert.equal(list.status, 200, list.body)
    assert.match(list.body, /127\.0\.0\.1/)
    const lifted = await request('DELETE', '/api/v1/bans/127.0.0.1', { authorization: bearer })
    assert.equal(lifted.status, 204, lifted.body)
    const again = await imapLogin()
    again.close()
  })
  test('graceful drain: SIGTERM to `haraka -c` lets a session in DATA finish; the message is delivered', async () => {
    await server.close()
    const cli = path.join(import.meta.dirname, '..', '..', 'packages', 'kernel', 'haraka', 'src', 'bin.ts')
    const child = spawn(process.execPath, [cli, '-c', root], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString()
    })
    child.stderr.on('data', (d: Buffer) => {
      out += d.toString()
    })
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    try {
      const submissionPort = await eventually(
        'the CLI is listening',
        async () => Number(/listening:.*\bsubmission=[\d.]+:(\d+)/.exec(out)?.[1]) || null,
        60_000,
      )
      const c = await LineClient.connect(submissionPort)
      assert.match(await c.smtp(null), /^220 /m)
      await c.smtp('EHLO client.test')
      assert.match(await c.smtp('STARTTLS'), /^220 /m)
      await c.starttls()
      await c.smtp('EHLO client.test')
      const plain = Buffer.from(`\0${ADMIN.user}\0${ADMIN.pass}`).toString('base64')
      assert.match(await c.smtp(`AUTH PLAIN ${plain}`), /^235 /m)
      await c.smtp(`MAIL FROM:<${ADMIN.user}>`)
      await c.smtp(`RCPT TO:<postmaster@${DOMAIN}>`)
      assert.match(await c.smtp('DATA'), /^354 /m)
      c.write(`From: <${ADMIN.user}>\r\nTo: <postmaster@${DOMAIN}>\r\nSubject: e2e during drain\r\n\r\n`)
      child.kill('SIGTERM')
      await eventually('the server to drain', async () => /draining, deadline/.test(out))
      c.write('the server is draining\r\n.\r\n')
      const reply = await c.smtp(null)
      assert.match(reply, /^250 /m, out.slice(-3000))
      await c.smtp('QUIT').catch(() => '')
      c.close()
      assert.equal(await exited, 0, out.slice(-2000))
    } finally {
      child.kill('SIGKILL')
    }
    await bootServer()
    const uids = await imapFind(ADMIN, 'INBOX', 'SUBJECT "e2e during drain"')
    assert.equal(uids.length, 1)
  })
})

/** Rspamd's milter runs as a container; without Docker or the image the scenario is skipped with the reason. */
const rspamdSkip = ((): string | false => {
  const r = spawnSync('docker', ['image', 'inspect', 'rspamd/rspamd:latest'], { stdio: 'ignore' })
  if (r.error) return 'docker is not installed'
  return r.status === 0 ? false : 'the rspamd/rspamd:latest image is not available (docker pull rspamd/rspamd)'
})()

describe('external plugins (@haraka/external): milter, policy delegation, MTA Hooks', () => {
  const GREY = `postmaster@${DOMAIN}`
  let policy: Awaited<ReturnType<typeof startPolicyServer>>
  let milter: MilterBox | null = null
  const files = ['plugins', 'external.ini'].map((f) => path.join(root, 'config', f))
  const saved = new Map<string, string | null>()

  before(async () => {
    const greylisting = greylist(0)
    policy = await startPolicyServer((r) => (r.recipient === GREY ? greylisting(r) : 'DUNNO'))
    if (rspamdSkip === false) {
      milter = await startRspamdMilter()
      await milter.ready()
    }
    for (const f of files) saved.set(f, fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null)
    const repo = path.resolve(import.meta.dirname, '..', '..')
    fs.appendFileSync(files[0] as string, `policy\n${milter ? 'milter\n' : ''}mtahooks\n`)
    fs.writeFileSync(
      files[1] as string,
      [
        '[policy.grey]',
        `socket = ${policy.socket}`,
        '[mtahooks.reference]',
        `command = node ${path.join(repo, 'conformance', 'external', 'reference-scanner.ts')}`,
        `allow_fs_read = ${repo}`,
        'stages = data',
        'properties = /rawMessage',
        'grant[] = /action',
        'grant[] = /response',
        'grant[] = /message/headers',
        'grant[] = /ext/org.example.reference',
        'timeout_ms = 5000',
        ...(milter ? ['[milter.rspamd]', `socket = ${milter.socket}`, 'timeout_ms = 30000'] : []),
        '',
      ].join('\n'),
    )
    await server.close()
    await bootServer()
  })

  after(async () => {
    await server.close()
    for (const [f, text] of saved) {
      if (text === null) fs.rmSync(f, { force: true })
      else fs.writeFileSync(f, text)
    }
    await bootServer()
    await policy?.close()
    await milter?.stop()
  })

  test('policy delegation: the greylisting server defers the first RCPT (450), the retry is accepted', async () => {
    const attempt = async () => {
      const c = await LineClient.connect(port('mx'))
      try {
        await c.smtp(null)
        await c.smtp('EHLO client.test')
        assert.match(await c.smtp(`MAIL FROM:<friend3@${SENDER}>`), /^250 /m)
        return await c.smtp(`RCPT TO:<${GREY}>`)
      } finally {
        c.close()
      }
    }
    assert.match(await attempt(), /^450 4\.2\.0 Greylisted/m)
    assert.match(await attempt(), /^250 /m)
    assert.equal(policy.requests.filter((r) => r.recipient === GREY).length, 2)
  })

  test('MTA Hooks: the reference scanner, run by Haraka over NDJSON, adds its header', async () => {
    const mail = { from: `friend4@${SENDER}`, to: [ADMIN.user], subject: 'e2e mta hooks' }
    assert.match(await smtpSend('mx', mail), /^250 /m)
    const [uid] = await imapFind(ADMIN, 'INBOX', 'SUBJECT "e2e mta hooks"')
    assert.match(await imapFetch(ADMIN, 'INBOX', uid as number), /^X-Reference-Scanner: clean\r\n/m)
  })

  test('milter: Rspamd refuses GTUBE and adds its headers to clean mail', { skip: rspamdSkip }, async () => {
    const spam = await smtpSend('mx', {
      from: `friend5@${SENDER}`,
      to: [ADMIN.user],
      subject: 'e2e gtube',
      body: GTUBE,
    })
    assert.match(spam, /^554 5\.7\.1 Gtube pattern/m)
    const mail = { from: `friend5@${SENDER}`, to: [ADMIN.user], subject: 'e2e milter clean' }
    assert.match(await smtpSend('mx', mail), /^250 /m)
    const [uid] = await imapFind(ADMIN, 'INBOX', 'SUBJECT "e2e milter clean"')
    assert.match(await imapFetch(ADMIN, 'INBOX', uid as number), /^X-Spamd-Bar: /m)
  })
})
