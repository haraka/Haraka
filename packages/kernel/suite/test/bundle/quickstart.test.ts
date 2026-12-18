import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, describe, test } from 'node:test'
import type { Server } from 'haraka'
import { main } from 'haraka/extension'
import { createServer, suite } from 'haraka-suite'
import { dnsServiceRef } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { type DnsRecord, dnsAuthorityRef, selfSignedCertificate } from '#onboard'
import { buildUi as buildAdminUi } from '../../src/admin-ui/build.ts'
import { buildUi as buildWebmailUi } from '../../src/webmail/build.ts'
import {
  autoconfigSections,
  buildUiPackages,
  quickstart,
  quickstartFiles,
  type QuickstartResult,
  UI_PACKAGES,
} from '../../src/bundle/index.ts'

// The quickstart end to end: write an install into a temp dir, boot the real server from it, then use every
// protocol as a client would.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-quickstart-'))
const root = path.join(tmp, 'install')
const uiDirs = {
  webmail: path.join(tmp, 'webmail'),
  'admin-ui': path.join(tmp, 'admin-ui'),
}
let out = ''
const warnings: string[] = []
let result: QuickstartResult
let server: Server
let ca: string
// the internet's DNS as the server sees it: empty, so mail to any remote domain bounces (NXDOMAIN, 5.1.2)
const dns = zoneResolver({})

async function boot() {
  server = await createServer({
    config: { dir: path.join(root, 'config') },
    log: { sinks: [{ format: 'json', write: (r) => void (r.level === 'warn' && warnings.push(r.msg)) }] },
    services: [
      { ref: dnsServiceRef, impl: dns },
      { ref: dnsAuthorityRef, impl: async () => ({ zone: 'example.test', negativeTtl: 900, dns }) },
    ],
  })
  await server.listen()
}

before(async () => {
  result = await quickstart(
    { domain: 'Example.Test', dir: root, ports: 'ephemeral', ipv4: ['192.0.2.10'], password: 'admin-password-1' },
    {
      certificate: (names) => selfSignedCertificate(names),
      dns: zoneResolver({}),
      // the zone's name servers, which have none of the records yet
      authority: async () => ({ zone: 'example.test', negativeTtl: 900, dns: zoneResolver({}) }),
      out: (t) => {
        out += t
      },
      now: () => Date.UTC(2026, 10, 29),
      buildUi: () =>
        buildUiPackages(UI_PACKAGES, async (_dir, name) => {
          if (name === 'webmail') await buildWebmailUi({ outDir: uiDirs.webmail })
          else {
            assert.equal(name, 'admin-ui')
            await buildAdminUi({ outDir: uiDirs['admin-ui'] })
          }
        }),
    },
  )
  for (const [file, dir] of [
    ['webmail.ini', uiDirs.webmail],
    ['admin.ini', uiDirs['admin-ui']],
  ] as const) {
    fs.writeFileSync(path.join(root, 'config', file), `[main]\nassets=${dir}\n`)
  }
  ca = fs.readFileSync(path.join(root, 'config', 'tls_cert.pem'), 'utf8')
  await boot()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('the quickstart config passes config check, and boots without an unknown-key warning', async () => {
  const check = { out: [] as string[], err: [] as string[] }
  const io = { out: (t: string) => void check.out.push(t), err: (t: string) => void check.err.push(t), fetch }
  assert.equal(await main(['config', 'check', '-c', root], io, [suite]), 0)
  assert.equal(check.err.join(''), '')
  assert.equal(
    check.out.join(''),
    `config OK (${path.join(root, 'config')})\nlisteners: mx 127.0.0.1:0, submission 127.0.0.1:0, submissions 127.0.0.1:0, managesieve 127.0.0.1:0, imap 127.0.0.1:0, imaps 127.0.0.1:0, pop3 127.0.0.1:0, pop3s 127.0.0.1:0, http 127.0.0.1:0\n`,
  )
  assert.deepEqual(
    warnings.filter((w) => /unknown (key|section)/.test(w)),
    [],
  )
})

const port = (name: string) => {
  const l = server.listeners.find((x) => x.name === name)
  assert.ok(l, `listener ${name}`)
  return l.port
}

/** A line-oriented TLS client: `until` reads until a line matches. */
async function tlsClient(p: number) {
  const socket = tls.connect({ host: '127.0.0.1', port: p, ca, servername: 'mail.example.test' })
  await new Promise<void>((resolve, reject) => {
    socket.once('secureConnect', resolve)
    socket.once('error', reject)
  })
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (d: string) => {
    buf += d
  })
  const until = async (re: RegExp) => {
    const m = await waitFor(() => re.exec(buf), String(re))
    const text = buf.slice(0, m.index + m[0].length)
    buf = buf.slice(m.index + m[0].length)
    return text
  }
  return { send: (s: string) => socket.write(`${s}\r\n`), until, close: () => socket.destroy() }
}

/** `bytes` is the body as sent (a signed Apple profile is DER); `body` the same as UTF-8. */
function httpsGet(
  p: string,
  headers: Record<string, string> = {},
  post?: string,
  method = post === undefined ? 'GET' : 'POST',
): Promise<{ status: number; body: string; bytes: Buffer; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: server.http?.port,
        path: p,
        method,
        ca,
        servername: 'mail.example.test',
        headers: { host: 'mail.example.test', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => {
          chunks.push(c)
        })
        res.on('end', () => {
          const bytes = Buffer.concat(chunks)
          resolve({ status: res.statusCode as number, body: bytes.toString('utf8'), bytes, headers: res.headers })
        })
      },
    )
    req.on('error', reject)
    req.end(post)
  })
}

const adminBasic = `Basic ${Buffer.from('admin@example.test:admin-password-1').toString('base64')}`

/** The admin submits a message to `rcpt` over implicit TLS. */
async function submit(rcpt: string, subject: string): Promise<void> {
  const smtp = await tlsClient(port('submissions'))
  await smtp.until(/^220 .*\r\n/m)
  smtp.send('EHLO client.test')
  await smtp.until(/^250 .*\r\n/m)
  smtp.send(`AUTH PLAIN ${Buffer.from('\0admin@example.test\0admin-password-1').toString('base64')}`)
  assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^235 /m)
  smtp.send('MAIL FROM:<admin@example.test>')
  await smtp.until(/^250 .*\r\n/m)
  smtp.send(`RCPT TO:<${rcpt}>`)
  assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^250 /m)
  smtp.send('DATA')
  await smtp.until(/^354 .*\r\n/m)
  smtp.send(`From: admin@example.test\r\nTo: ${rcpt}\r\nSubject: ${subject}\r\n\r\nhello\r\n.`)
  assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^250 /m)
  smtp.send('QUIT')
  smtp.close()
}

/** The DSN in the admin's INBOX that reports on the message with `subject`, as raw text. */
async function bounceOf(subject: string): Promise<string> {
  const imap = await tlsClient(port('imaps'))
  try {
    await imap.until(/^\* OK.*\r\n/m)
    imap.send('a LOGIN admin@example.test admin-password-1')
    assert.match(await imap.until(/^a (OK|NO|BAD).*\r\n/m), /^a OK/m)
    imap.send('x SELECT INBOX')
    await imap.until(/^x (OK|NO|BAD).*\r\n/m)
    for (let i = 0; i < 100; i++) {
      imap.send(`s${i} UID SEARCH HEADER Content-Type "delivery-status"`)
      const r = await imap.until(new RegExp(`^s${i} (OK|NO|BAD).*\\r\\n`, 'm'))
      for (const uid of (/^\* SEARCH ([\d ]+)\r\n/m.exec(r)?.[1] ?? '').trim().split(' ').filter(Boolean)) {
        imap.send(`f${uid} UID FETCH ${uid} BODY.PEEK[]`)
        const fetched = await imap.until(new RegExp(`^f${uid} (OK|NO|BAD).*\\r\\n`, 'm'))
        const m = /BODY\[\] \{(\d+)\}\r\n/.exec(fetched)
        const raw = m ? fetched.slice(m.index + m[0].length, m.index + m[0].length + Number(m[1])) : ''
        if (raw.includes(`Subject: ${subject}\r\n`)) return raw
      }
      await new Promise((res) => setTimeout(res, 100))
    }
    assert.fail(`no bounce of "${subject}" reached INBOX`)
  } finally {
    imap.close()
  }
}

/** Whether a message with `subject` is in the admin's INBOX (polled: delivery follows the 250). */
async function inInbox(subject: string): Promise<boolean> {
  const imap = await tlsClient(port('imaps'))
  try {
    await imap.until(/^\* OK.*\r\n/m)
    imap.send('a LOGIN admin@example.test admin-password-1')
    assert.match(await imap.until(/^a (OK|NO|BAD).*\r\n/m), /^a OK/m)
    imap.send('x SELECT INBOX')
    await imap.until(/^x (OK|NO|BAD).*\r\n/m)
    for (let i = 0; i < 100; i++) {
      imap.send(`s${i} SEARCH SUBJECT "${subject}"`)
      const r = await imap.until(new RegExp(`^s${i} (OK|NO|BAD).*\\r\\n`, 'm'))
      if (/^\* SEARCH \d/m.test(r)) return true
      await new Promise((res) => setTimeout(res, 100))
    }
    return false
  } finally {
    imap.close()
  }
}

/** The DNS records the onboard API tells the operator to publish for the domain. */
async function publishedRecords(): Promise<DnsRecord[]> {
  const r = await httpsGet('/api/v1/onboard/domains/example.test/records', { authorization: adminBasic })
  assert.equal(r.status, 200, r.body)
  return JSON.parse(r.body).records
}

/** mailauth's DKIM verdicts on `message`, `<d=> <s=> <result>`, against a zone holding only `records`. */
async function dkimResults(message: string, records: readonly DnsRecord[]): Promise<string[]> {
  const resolver = async (name: string, type: string) => {
    const txt = records.filter((r) => r.type === 'TXT' && r.name.replace(/\.$/, '') === name.toLowerCase())
    if (type !== 'TXT' || txt.length === 0) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return txt.map((r) => [r.value])
  }
  const { results } = await dkimVerify(Buffer.from(message), { resolver })
  return results.map((x) => `${x.signingDomain} ${x.selector} ${x.status.result}`)
}

describe('a user the operator adds for a new domain', () => {
  const ROLES = ['archive', 'drafts', 'inbox', 'junk', 'sent', 'trash']
  const json = { authorization: adminBasic, 'content-type': 'application/json' }

  test('the new domain gets postmaster@ and abuse@, aliases of the admin (RFC 5321 §4.5.1, RFC 2142)', async () => {
    await addUser('role@harakamail.test')
    const r = await httpsGet('/api/v1/directory/aliases?domain=harakamail.test', { authorization: adminBasic })
    assert.deepEqual(
      (JSON.parse(r.body).items as { address: string; targets: string[] }[]).map((a) => [a.address, a.targets]),
      [
        ['abuse@harakamail.test', ['admin@example.test']],
        ['postmaster@harakamail.test', ['admin@example.test']],
      ],
    )
    for (const rcpt of ['postmaster@harakamail.test', 'abuse@harakamail.test']) await submit(rcpt, 'to a role address')
    assert.ok(await inInbox('to a role address'), 'the messages reached the admin INBOX')
  })

  /** The operator adds `login` (a new domain's address) over the directory API; the principal's account id. */
  async function addUser(login: string): Promise<string> {
    const domain = login.slice(login.indexOf('@') + 1)
    assert.equal((await httpsGet(`/api/v1/directory/domains/${domain}`, json, '{}', 'PUT')).status, 200)
    const created = await httpsGet(
      '/api/v1/directory/principals',
      json,
      JSON.stringify({ name: login, emails: [login], password: 'first-login-password-1' }),
    )
    assert.equal(created.status, 201, created.body)
    return JSON.parse(created.body).account
  }

  /** Webmail's sign-in: the session cookie and its CSRF token. */
  async function webmailSignIn(login: string) {
    const r = await httpsGet(
      '/auth/login',
      { 'content-type': 'application/json', origin: 'https://mail.example.test' },
      JSON.stringify({ username: login, password: 'first-login-password-1' }),
    )
    assert.equal(r.status, 200, r.body)
    const cookie = String((r.headers['set-cookie'] as string[])[0]).split(';')[0] as string
    return { cookie, 'x-csrf-token': JSON.parse(r.body).csrfToken as string }
  }

  /** Webmail's first JMAP calls: the session, then Mailbox/get; the roles it lists. */
  async function webmailRoles(headers: Record<string, string>): Promise<string[]> {
    const session = await httpsGet('/.well-known/jmap', { cookie: headers.cookie as string })
    assert.equal(session.status, 200, session.body)
    const accountId = JSON.parse(session.body).primaryAccounts['urn:ietf:params:jmap:mail']
    const r = await httpsGet(
      '/jmap/api',
      { ...headers, 'content-type': 'application/json' },
      JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [['Mailbox/get', { accountId }, 'm']],
      }),
    )
    assert.equal(r.status, 200, r.body)
    const [[, got]] = JSON.parse(r.body).methodResponses
    return got.list.map((m: { role: string }) => m.role).sort()
  }

  test('the account exists with the default mailboxes before anyone signs in', async () => {
    const account = await addUser('new@harakamail.test')
    const r = await httpsGet(`/api/v1/store/verify?account=${account}`, { authorization: adminBasic }, '')
    assert.equal(r.status, 200, r.body)
    assert.deepEqual(JSON.parse(r.body).mail, [])
  })

  test('webmail first: Mailbox/get lists every default mailbox, also after a restart', async () => {
    await addUser('web@harakamail.test')
    const headers = await webmailSignIn('web@harakamail.test')
    assert.deepEqual(await webmailRoles(headers), ROLES)
    await server.close()
    await boot()
    assert.deepEqual(await webmailRoles(headers), ROLES)
  })

  test('IMAP first: LIST shows every default mailbox', async () => {
    await addUser('imap@harakamail.test')
    const imap = await tlsClient(port('imaps'))
    try {
      await imap.until(/^\* OK.*\r\n/m)
      imap.send('a LOGIN imap@harakamail.test first-login-password-1')
      assert.match(await imap.until(/^a (OK|NO|BAD).*\r\n/m), /^a OK/m)
      imap.send('l LIST "" "*" RETURN (SPECIAL-USE)')
      const list = await imap.until(/^l (OK|NO|BAD).*\r\n/m)
      for (const use of ['Archive', 'Drafts', 'Junk', 'Sent', 'Trash']) assert.match(list, new RegExp(`\\\\${use}\\)`))
      assert.match(list, /^\* LIST \([^)]*\) "\/" INBOX\r$/m)
    } finally {
      imap.close()
    }
  })
})

describe('haraka quickstart', () => {
  test('writes the install, prints the records and the doctor', () => {
    for (const f of [
      'me',
      'services',
      'plugins',
      'smtp.ini',
      'auth.ini',
      'imap.ini',
      'jmap.ini',
      'mcp.ini',
      'onboard.ini',
      'tls_key.pem',
    ])
      assert.ok(fs.existsSync(path.join(root, 'config', f)), f)
    assert.equal(fs.statSync(path.join(root, 'config', 'auth.ini')).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(path.join(root, 'config', 'me'), 'utf8'), 'mail.example.test\n')
    const configText = fs
      .readdirSync(path.join(root, 'config'), { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => fs.readFileSync(path.join(root, 'config', e.name), 'utf8'))
      .join('\n')
    assert.doesNotMatch(configText, /admin-password-1/)
    assert.equal(result.admin, 'admin@example.test')
    assert.match(out, /admin@example\.test/)
    // a global install of haraka-suite alone has no haraka command
    assert.ok(
      out.includes(
        `Run it as a service: see https://harakamail.com/start/mail-server#run-it-as-a-service\n` +
          `For a foreground run:\n\n  haraka-suite -c ${root}\n`,
      ),
    )
    assert.match(out, /example\.test\. 3600 IN MX 10 mail\.example\.test\./)
    assert.match(out, /r20261129\._domainkey\.example\.test\. 3600 IN TXT "v=DKIM1; k=rsa; p=/)
    assert.match(out, /v=spf1 ip4:192\.0\.2\.10 -all/)
    assert.match(out, /missing mx: No MX record: mail for example\.test cannot reach this server\. Set MX /)
    assert.match(out, /CalDAV: {4}https:\/\/mail\.example\.test\/dav\/ {2}\(calendars\)/)
    assert.match(out, /CardDAV: {3}https:\/\/mail\.example\.test\/dav\//)
    assert.match(out, /mobileconfig\?email=admin@example\.test/)
    assert.match(out, /MCP: {7}https:\/\/mail\.example\.test(:\d+)?\/mcp {2}\(AI assistants\)/)
    assert.match(out, /_caldavs\._tcp\.example\.test\. 3600 IN SRV 0 1 443 mail\.example\.test\./)
    assert.match(out, /_carddavs\._tcp\.example\.test\. 3600 IN TXT "path=\/dav\/"/)
    assert.equal(result.doctor?.ok, false)
    assert.ok(fs.readdirSync(path.join(root, 'config', 'dkim', 'example.test')).includes('r20261129.pem'))
  })

  test('SMTP submission over TLS with the admin login delivers to the local mailbox; IMAP reads it', async () => {
    assert.ok(port('managesieve') > 0)
    const smtp = await tlsClient(port('submissions'))
    await smtp.until(/^220 .*\r\n/m)
    smtp.send('EHLO client.test')
    await smtp.until(/^250 .*\r\n/m)
    smtp.send(`AUTH PLAIN ${Buffer.from('\0admin@example.test\0admin-password-1').toString('base64')}`)
    assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^235 /m)
    smtp.send('MAIL FROM:<admin@example.test>')
    await smtp.until(/^250 .*\r\n/m)
    // RFC 5321 §4.5.1: <Postmaster> with no domain reaches the domain's postmaster, an alias of the admin
    smtp.send('RCPT TO:<Postmaster>')
    assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^250 2\.1\.5 <postmaster@example\.test> /m)
    smtp.send('DATA')
    await smtp.until(/^354 .*\r\n/m)
    smtp.send('From: admin@example.test\r\nTo: postmaster@example.test\r\nSubject: quickstart works\r\n\r\nhello\r\n.')
    assert.match(await smtp.until(/^\d{3} .*\r\n/m), /^250 /m)
    smtp.send('QUIT')
    smtp.close()

    const imap = await tlsClient(port('imaps'))
    await imap.until(/^\* OK.*\r\n/m)
    imap.send('a LOGIN admin@example.test admin-password-1')
    assert.match(await imap.until(/^a (OK|NO|BAD).*\r\n/m), /^a OK/m)
    imap.send('z LOGOUT')
    imap.close()
    assert.ok(await inInbox('quickstart works'), 'the message reached INBOX')
  })

  test('abuse@ is an alias of the admin too (RFC 2142)', async () => {
    await submit('abuse@example.test', 'quickstart abuse')
    assert.ok(await inInbox('quickstart abuse'), 'the message reached INBOX')
  })

  test('iOS Mail finds Sent by its special use; the copy it APPENDs after sending is in the JMAP Sent mailbox', async () => {
    const imap = await tlsClient(port('imaps'))
    await imap.until(/^\* OK.*\r\n/m)
    imap.send('a LOGIN admin@example.test admin-password-1')
    await imap.until(/^a (OK|NO|BAD).*\r\n/m)
    imap.send('l LIST "" "*"')
    assert.match(await imap.until(/^l (OK|NO|BAD).*\r\n/m), /^\* LIST \(\\HasNoChildren \\Sent\) "\/" Sent\r$/m)
    const copy = 'From: admin@example.test\r\nTo: bob@example.net\r\nSubject: sent from iOS\r\n\r\nhello\r\n'
    imap.send(`p APPEND Sent (\\Seen) "06-Dec-2026 10:00:00 -0800" {${copy.length}+}\r\n${copy}`)
    assert.match(await imap.until(/^p (OK|NO|BAD).*\r\n/m), /^p OK \[APPENDUID /m)
    imap.send('z LOGOUT')
    imap.close()

    const basic = `Basic ${Buffer.from('admin@example.test:admin-password-1').toString('base64')}`
    const session = JSON.parse((await httpsGet('/.well-known/jmap', { authorization: basic })).body)
    const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
    const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']
    const call = async (methodCalls: unknown[]) =>
      JSON.parse(
        (
          await httpsGet(
            '/jmap/api',
            { authorization: basic, 'content-type': 'application/json' },
            JSON.stringify({ using, methodCalls }),
          )
        ).body,
      ).methodResponses
    const [
      [
        ,
        {
          ids: [sent],
        },
      ],
    ] = await call([['Mailbox/query', { accountId, filter: { role: 'sent' } }, 'm']])
    const found = await call([
      ['Email/query', { accountId, filter: { inMailbox: sent } }, 'q'],
      [
        'Email/get',
        { accountId, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['subject'] },
        'g',
      ],
    ])
    assert.deepEqual(
      found[1][1].list.map((e: { subject: string }) => e.subject),
      ['sent from iOS'],
    )
  })

  test('HTTPS: webmail, JMAP session, autoconfig, onboard records for the admin', async () => {
    const admin = await httpsGet('/admin/')
    assert.equal(admin.status, 200)
    assert.match(String(admin.headers['content-security-policy']), /script-src 'self'/)
    const webmail = await httpsGet('/webmail/')
    assert.equal(webmail.status, 200)
    assert.match(webmail.body, /<html/i)
    const basic = `Basic ${Buffer.from('admin@example.test:admin-password-1').toString('base64')}`
    const session = await httpsGet('/.well-known/jmap', { authorization: basic })
    assert.equal(session.status, 200, session.body)
    assert.match(session.body, /urn:ietf:params:jmap:mail/)
    const auto = await httpsGet('/mail/config-v1.1.xml?emailaddress=admin%40example.test')
    assert.equal(auto.status, 200)
    assert.match(auto.body, /<hostname>mail\.example\.test<\/hostname>/)
    const records = await httpsGet('/api/v1/onboard/domains/example.test/records', { authorization: basic })
    assert.equal(records.status, 200, records.body)
    assert.ok((JSON.parse(records.body).records as { id: string }[]).some((r) => r.id === 'dkim:r20261129'))
    const mcp = await httpsGet('/.well-known/oauth-protected-resource/mcp')
    assert.equal(mcp.status, 200, mcp.body)
    assert.match(JSON.parse(mcp.body).resource, /^https:\/\/mail\.example\.test(:\d+)?\/mcp$/)
    const as = await httpsGet('/.well-known/oauth-authorization-server')
    assert.ok(JSON.parse(as.body).scopes_supported.includes('mail:send'))
  })

  test('each host shows its own name: the webmail, the admin UI and the MCP resource', async () => {
    const json = async (host: string, p: string) =>
      JSON.parse((await httpsGet(p, { host })).body) as Record<string, string>
    assert.equal((await json('mail.example.test', '/webmail/config.json')).title, 'mail.example.test mail')
    assert.equal((await json('mail.example.test', '/admin/config.json')).title, 'mail.example.test admin')
    // the domain itself is a local domain on no certificate: still one of the server's names
    assert.equal((await json('example.test', '/webmail/config.json')).title, 'example.test mail')
    assert.equal((await json('example.test', '/admin/config.json')).title, 'example.test admin')
    // the installed app is named like the tab
    assert.equal((await json('example.test', '/webmail/manifest.webmanifest')).name, 'example.test mail')
    // a second domain the operator added serves its own name from the same server
    assert.equal((await json('harakamail.test', '/webmail/config.json')).title, 'harakamail.test mail')
    assert.equal((await json('harakamail.test', '/admin/config.json')).title, 'harakamail.test admin')
    const mcp = JSON.parse((await httpsGet('/.well-known/oauth-protected-resource', { host: 'example.test' })).body)
    assert.match(mcp.resource, /^https:\/\/example\.test(:\d+)?\/mcp$/)
    assert.equal(mcp.resource_name, 'example.test mail')
    // a Host the server does not serve gets the default title and the canonical resource
    assert.equal((await json('other.test', '/webmail/config.json')).title, 'Haraka Webmail')
    assert.equal((await json('other.test', '/admin/config.json')).title, 'Haraka Admin')
    assert.equal((await json('other.test', '/webmail/manifest.webmanifest')).name, 'Haraka Webmail')
    const canonical = JSON.parse((await httpsGet('/.well-known/oauth-protected-resource', { host: 'other.test' })).body)
    assert.match(canonical.resource, /^https:\/\/mail\.example\.test(:\d+)?\/mcp$/)
    assert.equal(canonical.resource_name, 'Haraka MCP')
  })

  test('calendars and contacts: well-known redirect, a default calendar and address book, one Apple profile', async () => {
    const wellKnown = await httpsGet('/.well-known/caldav')
    assert.equal(wellKnown.status, 301)
    assert.equal(wellKnown.headers.location, '/dav/')
    const basic = `Basic ${Buffer.from('admin@example.test:admin-password-1').toString('base64')}`
    const propfind = (p: string, body: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = https.request(
          {
            host: '127.0.0.1',
            port: server.http?.port,
            path: p,
            method: 'PROPFIND',
            ca,
            servername: 'mail.example.test',
            headers: { host: 'mail.example.test', authorization: basic, depth: '1', 'content-type': 'application/xml' },
          },
          (res) => {
            let text = ''
            res.setEncoding('utf8')
            res.on('data', (c) => {
              text += c
            })
            res.on('end', () => resolve({ status: res.statusCode as number, body: text }))
          },
        )
        req.on('error', reject)
        req.end(body)
      })
    const root = await propfind('/dav/', '<propfind xmlns="DAV:"><prop><current-user-principal/></prop></propfind>')
    assert.equal(root.status, 207, root.body)
    const principal = /<[^>]*current-user-principal>\s*<[^>]*href>([^<]+)</.exec(root.body)?.[1] as string
    const homes = await propfind(
      principal,
      '<propfind xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><prop><C:calendar-home-set/></prop></propfind>',
    )
    const home = /<[^>]*calendar-home-set>\s*<[^>]*href>([^<]+)</.exec(homes.body)?.[1]
    assert.ok(home, homes.body)
    const calendars = await propfind(
      home,
      '<propfind xmlns="DAV:"><prop><resourcetype/><displayname/></prop></propfind>',
    )
    assert.match(calendars.body, /<[^>]*displayname>Calendar</)
    const books = await propfind(
      home.replace('/calendars/', '/addressbooks/'),
      '<propfind xmlns="DAV:"><prop><displayname/></prop></propfind>',
    )
    assert.match(books.body, /<[^>]*displayname>Contacts</)
    const profile = await httpsGet('/mobileconfig?email=admin@example.test')
    assert.equal(profile.status, 200)
    // signed (CMS) with the install's TLS certificate: the signature verifies, and the certificate it carries is the
    // one this test's client trusts (`ca`); the self-signed install certificate is no CA to chain to
    const file = path.join(tmp, 'profile.mobileconfig')
    const certs = path.join(tmp, 'profile-certs.pem')
    fs.writeFileSync(file, profile.bytes)
    const verified = spawnSync(
      'openssl',
      ['cms', '-verify', '-inform', 'DER', '-in', file, '-noverify', '-certsout', certs],
      { encoding: 'utf8' },
    )
    assert.equal(verified.status, 0, verified.stderr)
    assert.match(verified.stderr, /Verification successful/)
    assert.ok(new X509Certificate(fs.readFileSync(certs)).raw.equals(new X509Certificate(ca).raw))
    for (const type of ['com.apple.mail.managed', 'com.apple.caldav.account', 'com.apple.carddav.account'])
      assert.ok(verified.stdout.includes(`<string>${type}</string>`), type)
  })

  test('a bounce is DKIM-signed with the domain key and verifies against the published records', async () => {
    await submit('someone@nowhere.test', 'bounce before rotation')
    const dsn = await bounceOf('bounce before rotation')
    assert.match(dsn, /^From: Mail Delivery System <MAILER-DAEMON@mail\.example\.test>\r$/m)
    assert.deepEqual(await dkimResults(dsn, await publishedRecords()), ['example.test r20261129 pass'])
  })

  test('rotation: the new key signs once published and activated; the old record stays published until retire_after', async () => {
    const api = (method: string, p: string, body?: unknown) =>
      httpsGet(
        `/api/v1/onboard/domains/example.test/dkim${p}`,
        { authorization: adminBasic, 'content-type': 'application/json' },
        body === undefined ? undefined : JSON.stringify(body),
        method,
      )
    const generated = await api('POST', '', { algorithm: 'rsa-sha256', bits: 1024 })
    assert.equal(generated.status, 201, generated.body)
    const next = JSON.parse(generated.body) as { selector: string; state: string }
    assert.equal(next.state, 'pending')
    assert.equal((await api('POST', `/${next.selector}/activate`, {})).status, 409)
    // the operator publishes what the records page lists, the pending key's record included
    const zone: Record<string, { TXT: string[] }> = {}
    for (const r of await publishedRecords()) {
      const name = r.name.replace(/\.$/, '')
      if (r.type === 'TXT') zone[name] = { TXT: [...(zone[name]?.TXT ?? []), r.value] }
    }
    dns.set(zone)
    const activated = await api('POST', `/${next.selector}/activate`, {})
    assert.equal(activated.status, 200, activated.body)

    await submit('someone@nowhere.test', 'bounce after rotation')
    const records = await publishedRecords()
    assert.deepEqual(await dkimResults(await bounceOf('bounce after rotation'), records), [
      `example.test ${next.selector} pass`,
    ])
    // mail signed before the switch (still queued, or verified late) verifies against what is still published
    assert.deepEqual(await dkimResults(await bounceOf('bounce before rotation'), records), [
      'example.test r20261129 pass',
    ])
    const kept = await api('DELETE', '/r20261129')
    assert.equal(kept.status, 409, kept.body)
    assert.equal(JSON.parse(kept.body).type, 'key-retiring')
  })

  test('a second run refuses to overwrite; --force keeps the admin and the DKIM key', async () => {
    const seams = {
      certificate: (names: readonly string[]) => selfSignedCertificate(names),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    }
    await assert.rejects(quickstart({ domain: 'example.test', dir: root }, seams), /holds a Haraka config/)
    const activeKeys = () =>
      fs.readdirSync(path.join(root, 'config', 'dkim', 'example.test')).filter((f) => f.endsWith('.pem'))
    const before = activeKeys()
    assert.equal(before.length, 1)
    const secrets = ['auth.ini', 'deliver.ini', 'tls_key.pem'].map((f) => path.join(root, 'config', f))
    for (const f of secrets) fs.chmodSync(f, 0o644)
    const again = await quickstart(
      { domain: 'example.test', dir: root, force: true, password: 'admin-password-2' },
      seams,
    )
    assert.equal(again.doctor, null)
    assert.deepEqual(activeKeys(), before)
    for (const f of secrets) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f)
  })

  test('builds the webmail and admin UI apps, so the server need not', () => {
    assert.match(out, /Built webmail, admin-ui of this checkout\.\n/)
    for (const [name, dir] of Object.entries(uiDirs)) assert.ok(fs.existsSync(path.join(dir, 'index.html')), name)
    assert.deepEqual(
      UI_PACKAGES.map((p) => p.name),
      ['webmail', 'admin-ui'],
    )
  })

  test('UI builds: an installed package has nothing to build; a failing build is a notice with the command and the owner', async () => {
    const installed = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ui-installed-'))
    const failing = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ui-failing-'))
    try {
      fs.writeFileSync(path.join(installed, 'index.html'), '')
      assert.deepEqual(
        await buildUiPackages([{ name: 'webmail', dir: installed }], async () =>
          assert.fail('no sources: nothing to build'),
        ),
        { built: [], notices: [] },
      )
      // a source package whose npm script fails: the notice carries the script's last output line
      fs.mkdirSync(path.join(failing, 'ui', 'webmail'), { recursive: true })
      fs.writeFileSync(path.join(failing, 'ui', 'webmail', 'main.tsx'), '')
      fs.writeFileSync(
        path.join(failing, 'build.js'),
        `console.error("Cannot find package 'esbuild'\\n    at makeError"); process.exit(1)`,
      )
      fs.writeFileSync(
        path.join(failing, 'package.json'),
        JSON.stringify({ name: 'failing-ui', scripts: { 'webmail:build': 'node build.js' } }),
      )
      const failed = await buildUiPackages([{ name: 'webmail', dir: failing }])
      assert.deepEqual(failed.built, [])
      assert.deepEqual(failed.notices, [
        `webmail: not built: npm run webmail:build failed (    at makeError); run "cd ${failing} && npm run webmail:build" as the owner of ${failing}`,
      ])
      // a script that fails without a word: the notice carries its exit code
      fs.writeFileSync(path.join(failing, 'build.js'), 'process.exit(3)')
      assert.deepEqual((await buildUiPackages([{ name: 'webmail', dir: failing }])).notices, [
        `webmail: not built: npm run webmail:build failed (exit 3); run "cd ${failing} && npm run webmail:build" as the owner of ${failing}`,
      ])
      // quickstart prints the notices
      let text = ''
      const dir = path.join(tmp, 'notices')
      await quickstart(
        { domain: 'example.test', dir, ports: 'ephemeral', password: 'admin-password-3' },
        {
          certificate: (names: readonly string[]) => selfSignedCertificate(names),
          dns: null,
          out: (t) => {
            text += t
          },
          buildUi: async () => ({ built: [], notices: failed.notices }),
        },
      )
      assert.match(text, /The webmail and admin UI apps are not built;[^\n]*\n(?: {2}[^\n]*\n)+\n/)
      assert.ok(text.includes(`  ${failed.notices[0]}\n`))
      assert.doesNotMatch(text, /Built /)
    } finally {
      for (const d of [installed, failing]) fs.rmSync(d, { recursive: true, force: true })
    }
  })

  test('UI builds: a checkout the user cannot write to is skipped with a notice', {
    skip: process.getuid?.() === 0 && 'root writes anywhere',
  }, async () => {
    const locked = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ui-locked-'))
    try {
      fs.mkdirSync(path.join(locked, 'ui', 'webmail'), { recursive: true })
      fs.writeFileSync(path.join(locked, 'ui', 'webmail', 'main.tsx'), '')
      fs.chmodSync(locked, 0o500)
      const { built, notices } = await buildUiPackages([{ name: 'webmail', dir: locked }], async () =>
        assert.fail('must not run'),
      )
      assert.deepEqual(built, [])
      assert.equal(notices.length, 1)
      assert.match(
        notices[0] as string,
        new RegExp(
          `^webmail: not built: ${locked} is not writable by [^;]+; run "cd ${locked} && npm run webmail:build" as the owner of ${locked}$`,
        ),
      )
    } finally {
      fs.chmodSync(locked, 0o700)
      fs.rmSync(locked, { recursive: true, force: true })
    }
  })

  test('--password-file: the password goes into a 0600 file, not the output', async () => {
    const file = path.join(tmp, 'admin-password')
    const seams = {
      certificate: (names: readonly string[]) => selfSignedCertificate(names),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    }
    const pwDir = path.join(tmp, 'pw-file-install')
    const printed = () => {
      let text = ''
      return {
        text: () => text,
        out: (t: string) => {
          text += t
        },
      }
    }
    const first = printed()
    const made = await quickstart(
      { domain: 'example.test', dir: pwDir, ports: 'ephemeral', passwordFile: file },
      { ...seams, out: first.out },
    )
    assert.equal(fs.readFileSync(file, 'utf8'), `${made.password}\n`)
    assert.equal(fs.statSync(file).mode & 0o600, 0o600)
    assert.doesNotMatch(first.text(), new RegExp(made.password))
    assert.match(first.text(), new RegExp(`password: {2}written to ${file} {3}\\(generated`))
    // a given password and a file left world-readable: still the file, still 0600
    fs.chmodSync(file, 0o644)
    const second = printed()
    const given = await quickstart(
      { domain: 'example.test', dir: pwDir, force: true, password: 'given-password-1', passwordFile: file },
      { ...seams, out: second.out },
    )
    assert.equal(given.password, 'given-password-1')
    assert.equal(fs.readFileSync(file, 'utf8'), 'given-password-1\n')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.doesNotMatch(second.text(), /given-password-1/)
    assert.match(second.text(), new RegExp(`password: {2}written to ${file}\\n`))
    assert.doesNotMatch(second.text(), /generated/)
  })

  test('no display name is pinned to the first domain', () => {
    const files = quickstartFiles({ domain: 'example.test', host: 'mail.example.test', dir: tmp })
    assert.equal(files['config/webmail.ini'], undefined)
    assert.doesNotMatch(files['config/autoconfig.ini'] as string, /\nname=/)
  })

  test('an IPv6 address binds every listener to ::, IPv4 alone keeps 0.0.0.0, --listen wins', () => {
    const base = { domain: 'example.test', host: 'mail.example.test', dir: tmp, ipv4: ['192.0.2.10'] }
    const binds = (files: Record<string, string>) => [
      ...[...(files['config/smtp.ini'] as string).matchAll(/^host=(.*)$/gm)].map((m) => m[1]),
      /^host=(.*)$/m.exec(files['config/http.ini'] as string)?.[1],
      /^host=(.*)$/m.exec(files['config/managesieve.ini'] as string)?.[1],
      ...[...(files['config/imap.ini'] as string).matchAll(/^imaps?=(.*):\d+$/gm)].map((m) => m[1]),
      ...[...(files['config/pop3.ini'] as string).matchAll(/^pop3s?=(.*):\d+$/gm)].map((m) => m[1]),
      /^listen=(.*):80$/m.exec(files['config/onboard.ini'] as string)?.[1],
    ]
    assert.deepEqual(binds(quickstartFiles({ ...base, ipv6: ['2001:db8::10'] })), [
      ...Array(5).fill('::'),
      ...Array(5).fill('[::]'),
    ])
    assert.deepEqual(binds(quickstartFiles(base)), [...Array(5).fill('0.0.0.0'), ...Array(5).fill('0.0.0.0')])
    assert.deepEqual(binds(quickstartFiles({ ...base, ipv6: ['2001:db8::10'], listen: '0.0.0.0' })), [
      ...Array(10).fill('0.0.0.0'),
    ])
  })

  test('offset ports are what clients are told; standard and ephemeral ports keep the defaults', () => {
    assert.deepEqual(autoconfigSections('mail.example.test', { offset: 8000 }), {
      main: { host: 'mail.example.test', https_port: 8443 },
      imap: { port: 8993 },
      pop3: { port: 8995 },
      submission: { port: 8465 },
      submission_starttls: { port: 8587 },
      mta_sts: { mode: 'testing' },
    })
    for (const plan of ['standard', 'ephemeral'] as const)
      assert.deepEqual(autoconfigSections('mail.example.test', plan), {
        main: { host: 'mail.example.test' },
        mta_sts: { mode: 'testing' },
      })
  })

  test('bad input', async () => {
    const seams = {
      certificate: () => ({ key: '', cert: '' }),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    }
    await assert.rejects(quickstart({ domain: 'not a domain', dir: tmp }, seams), /not a domain name/)
    await assert.rejects(quickstart({ domain: 'example.test', host: 'bad host', dir: tmp }, seams), /not a host name/)
    await assert.rejects(
      quickstart({ domain: 'example.test', admin: 'x@other.test', dir: tmp }, seams),
      /must be in example\.test/,
    )
  })

  test('a port offset past 65535 fails before any config is in place', async () => {
    const dir = path.join(tmp, 'offset-too-far')
    const seams = {
      certificate: () => ({ key: '', cert: '' }),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    }
    await assert.rejects(
      quickstart({ domain: 'example.test', dir, ports: { offset: 65100 }, password: 'admin-password-4' }, seams),
      /invalid generated config: .*must be at most 65535/,
    )
    assert.equal(fs.existsSync(path.join(dir, 'config')), false)
  })

  test('a file where config/ goes fails the run and stays as it was', async () => {
    const dir = path.join(tmp, 'config-is-a-file')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'config'), 'mine\n')
    const seams = {
      certificate: () => ({ key: '', cert: '' }),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    }
    await assert.rejects(
      quickstart({ domain: 'example.test', dir, password: 'admin-password-5' }, seams),
      (err: NodeJS.ErrnoException) => err.code === 'ENOTDIR',
    )
    assert.equal(fs.readFileSync(path.join(dir, 'config'), 'utf8'), 'mine\n')
  })
})
