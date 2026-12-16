import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import plist from 'plist'
import {
  autoconfigMounts,
  type CertificateSource,
  type ClientSettings,
  clientSettings,
  mtaStsId,
} from '../../src/autoconfig/index.ts'
import { testChain } from './support/chain.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-autoconfig-'))
let server: Server
/** The server's TLS certificate (leaf, then intermediate) and the root a device trusts. */
const chain = testChain()

interface Reply<B = string> {
  status: number
  headers: http.IncomingHttpHeaders
  body: B
}

interface RequestOptions {
  host?: string
  method?: string
  body?: string
  /** The body as the bytes sent (a signed profile is DER). */
  raw?: boolean
}

function request(p: string, opts: RequestOptions & { raw: true }): Promise<Reply<Buffer>>
function request(p: string, opts?: RequestOptions): Promise<Reply<string>>
function request(p: string, opts: RequestOptions = {}): Promise<Reply<string> | Reply<Buffer>> {
  return new Promise<Reply<string> | Reply<Buffer>>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.http?.port,
        path: p,
        method: opts.method ?? 'GET',
        headers: { host: opts.host ?? 'mail.example.test', ...(opts.body ? { 'content-type': 'text/xml' } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => {
          chunks.push(c)
        })
        res.on('end', () => {
          const bytes = Buffer.concat(chunks)
          const base = { status: res.statusCode as number, headers: res.headers }
          resolve(opts.raw ? { ...base, body: bytes } : { ...base, body: bytes.toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    req.end(opts.body)
  })
}

/** `openssl cms -verify` against the root alone: the profile text once the signature and the chain verify. */
function verifyProfile(der: Buffer): string {
  const file = path.join(tmp, 'profile.mobileconfig')
  const out = path.join(tmp, 'profile.plist')
  fs.writeFileSync(file, der)
  const r = spawnSync('openssl', ['cms', '-verify', '-inform', 'DER', '-in', file, '-CAfile', CA, '-out', out], {
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr ?? '', /Verification successful/)
  return fs.readFileSync(out, 'utf8')
}
const CA = path.join(tmp, 'root.pem')

before(async () => {
  fs.writeFileSync(CA, chain.rootPem)
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(
    accounts,
    JSON.stringify({ accounts: [{ login: 'alice@example.test', password: 'alice-password' }] }),
  )
  server = await createServer({
    config: {
      services: ['auth', 'autoconfig'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      tls: { main: { key: chain.keyPem, cert: chain.chainPem } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts, operator: 'root@example.test', password: 'root-password-1' },
      },
      autoconfig: { main: { name: 'Example Mail' }, pop3: { enabled: 'true' }, mta_sts: { mode: 'enforce' } },
    },
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('Mozilla autoconfig', () => {
  test('answers for a directory domain, by address or by the autoconfig host name', async () => {
    const byAddress = await request('/mail/config-v1.1.xml?emailaddress=alice%40example.test')
    assert.equal(byAddress.status, 200)
    assert.match(byAddress.headers['content-type'] as string, /^application\/xml/)
    assert.match(
      byAddress.body,
      /<incomingServer type="imap">\s*<hostname>mail\.example\.test<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/,
    )
    assert.match(byAddress.body, /<incomingServer type="pop3">[\s\S]*<port>995<\/port>/)
    assert.match(byAddress.body, /<outgoingServer type="smtp">[\s\S]*<port>465<\/port>[\s\S]*<socketType>SSL/)
    assert.match(byAddress.body, /<outgoingServer type="smtp">[\s\S]*<port>587<\/port>[\s\S]*<socketType>STARTTLS/)
    assert.match(byAddress.body, /<username>%EMAILADDRESS%<\/username>/)
    assert.match(byAddress.body, /<displayName>Example Mail<\/displayName>/)
    assert.match(
      byAddress.body,
      /<\/emailProvider>\s*<addressBook type="carddav">[\s\S]*<serverURL>https:\/\/mail\.example\.test\/dav\/<\/serverURL>\s*<\/addressBook>\s*<calendar type="caldav">/,
    )
    const byHost = await request('/.well-known/autoconfig/mail/config-v1.1.xml', { host: 'autoconfig.example.test' })
    assert.equal(byHost.status, 200)
    assert.match(byHost.body, /<domain>example\.test<\/domain>/)
  })

  test('unknown domains, bad addresses and other methods are refused', async () => {
    assert.equal((await request('/mail/config-v1.1.xml?emailaddress=bob%40other.test')).status, 404)
    assert.equal((await request('/mail/config-v1.1.xml?emailaddress=%3Cscript%3E')).status, 404)
    assert.equal((await request('/mail/config-v1.1.xml', { method: 'POST', body: 'x' })).status, 405)
  })
})

const pox = (
  email: string,
  schema = 'http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a',
) =>
  `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request><EMailAddress>${email}</EMailAddress><AcceptableResponseSchema>${schema}</AcceptableResponseSchema></Request>
</Autodiscover>`

describe('Autodiscover', () => {
  test('POX: IMAP, POP3 and SMTP settings with the address as login, any path case', async () => {
    for (const p of [
      '/autodiscover/autodiscover.xml',
      '/Autodiscover/Autodiscover.xml',
      '/AutoDiscover/AutoDiscover.xml',
    ]) {
      const r = await request(p, { method: 'POST', body: pox('alice@example.test'), host: 'autodiscover.example.test' })
      assert.equal(r.status, 200, p)
      assert.match(r.body, /<Type>IMAP<\/Type>\s*<Server>mail\.example\.test<\/Server>\s*<Port>993<\/Port>/)
      assert.match(r.body, /<Type>POP3<\/Type>/)
      assert.match(r.body, /<Type>SMTP<\/Type>[\s\S]*<Port>465<\/Port>[\s\S]*<Encryption>SSL<\/Encryption>/)
      assert.match(r.body, /<LoginName>alice@example\.test<\/LoginName>/)
    }
  })

  test('POX errors: unknown user domain (600), mobile schema (601), GET (600), too large (413)', async () => {
    const unknown = await request('/autodiscover/autodiscover.xml', { method: 'POST', body: pox('bob@other.test') })
    assert.match(unknown.body, /<ErrorCode>600<\/ErrorCode>/)
    const mobile = await request('/autodiscover/autodiscover.xml', {
      method: 'POST',
      body: pox(
        'alice@example.test',
        'http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006',
      ),
    })
    assert.match(mobile.body, /<ErrorCode>601<\/ErrorCode>/)
    assert.match((await request('/autodiscover/autodiscover.xml')).body, /<ErrorCode>600<\/ErrorCode>/)
    const big = await request('/autodiscover/autodiscover.xml', { method: 'POST', body: 'x'.repeat(70_000) })
    assert.equal(big.status, 413)
    assert.equal((await request('/autodiscover/autodiscover.xml', { method: 'PUT', body: 'x' })).status, 405)
    assert.equal((await request('/autodiscover/other')).status, 404)
  })

  test('JSON: AutodiscoverV1 points at the POX URL; other protocols are invalid', async () => {
    const ok = await request('/autodiscover/autodiscover.json/v1.0/alice@example.test?Protocol=AutodiscoverV1')
    assert.equal(ok.status, 200)
    assert.deepEqual(JSON.parse(ok.body), {
      Protocol: 'AutodiscoverV1',
      Url: 'https://mail.example.test/autodiscover/autodiscover.xml',
    })
    const query = await request('/autodiscover/autodiscover.json?Email=alice@example.test&Protocol=autodiscoverv1')
    assert.equal(query.status, 200)
    const eas = await request('/autodiscover/autodiscover.json/v1.0/alice@example.test?Protocol=ActiveSync')
    assert.equal(eas.status, 400)
    assert.equal(JSON.parse(eas.body).ErrorCode, 'InvalidProtocol')
    assert.equal(
      (await request('/autodiscover/autodiscover.json/v1.0/bob@other.test?Protocol=AutodiscoverV1')).status,
      404,
    )
    assert.equal((await request('/autodiscover/autodiscover.json/v1.0/%E0%A4%A?Protocol=AutodiscoverV1')).status, 404)
  })
})

describe('MTA-STS policy and Apple profile', () => {
  test('the policy file on the mta-sts host (RFC 8461 §3.2)', async () => {
    const r = await request('/.well-known/mta-sts.txt', { host: 'mta-sts.example.test' })
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'] as string, /^text\/plain/)
    assert.equal(r.body, 'version: STSv1\r\nmode: enforce\r\nmx: mail.example.test\r\nmax_age: 604800\r\n')
    assert.equal((await request('/.well-known/mta-sts.txt', { host: 'mta-sts.other.test' })).status, 404)
    assert.equal((await request('/.well-known/mta-sts.txt', { method: 'POST', body: 'x' })).status, 405)
    assert.match(mtaStsId(r.body), /^[0-9a-f]{20}$/)
  })

  test('a mobileconfig signed with the TLS certificate (CMS), with a stable UUID per address', async () => {
    const r = await request('/mobileconfig?email=alice@example.test', { raw: true })
    assert.equal(r.status, 200)
    assert.equal(r.headers['content-type'], 'application/x-apple-aspen-config')
    assert.match(r.headers['content-disposition'] as string, /example\.test\.mobileconfig/)
    // DER, as a signed profile is; the root alone verifies it, the intermediate rides along
    assert.equal(r.body[0], 0x30)
    const text = verifyProfile(r.body)
    assert.match(text, /<key>PayloadType<\/key>\s*<string>com\.apple\.mail\.managed<\/string>/)
    assert.match(text, /<key>IncomingMailServerPortNumber<\/key>\s*<integer>993<\/integer>/)
    assert.match(text, /<key>OutgoingMailServerUseSSL<\/key>\s*<true\/>/)
    const profile = plist.parse(text) as { PayloadContent: Record<string, unknown>[] }
    assert.deepEqual(
      profile.PayloadContent.map((p) => [p.PayloadType, p.CalDAVPrincipalURL ?? p.CardDAVPrincipalURL ?? null]),
      [
        ['com.apple.mail.managed', null],
        ['com.apple.caldav.account', 'https://mail.example.test/dav/'],
        ['com.apple.carddav.account', 'https://mail.example.test/dav/'],
      ],
    )
    // the same profile each time (the ECDSA signature itself never repeats)
    assert.equal(verifyProfile((await request('/mobileconfig?email=alice@example.test', { raw: true })).body), text)
    assert.equal((await request('/mobileconfig?email=nope')).status, 404)
    assert.equal((await request('/mobileconfig?email=alice@example.test', { method: 'POST', body: 'x' })).status, 405)
  })
})

describe('without a directory', () => {
  const settings = clientSettings(
    {
      main: { host: '', name: '', https_port: 443 },
      imap: { enabled: false, host: '', port: 993, tls: 'implicit' },
      pop3: { enabled: false, host: '', port: 995, tls: 'implicit' },
      submission: { enabled: false, host: '', port: 465, tls: 'implicit' },
      submission_starttls: { enabled: true, port: 587 },
      jmap: { enabled: true, url: '' },
      dav: { enabled: false, url: '' },
      mta_sts: { mode: 'none', max_age: 86_400, mx: ['*.Example.net'] },
    },
    'MX.example.org',
  )
  const mounts = autoconfigMounts(() => settings)
  const call = (prefix: string, url: string) => {
    const m = mounts.find((x) => x.prefix === prefix)
    assert.ok(m)
    return m.handle(new Request(url), undefined)
  }

  test('settings fall back to config/me; STARTTLS submission alone; JMAP URL default', () => {
    assert.equal(settings.host, 'mx.example.org')
    assert.equal(settings.imap, null)
    assert.deepEqual(settings.submission, [{ host: 'mx.example.org', port: 587, tls: 'starttls' }])
    assert.equal(settings.jmap, 'https://mx.example.org/.well-known/jmap')
    assert.deepEqual(settings.mtaSts.mx, ['*.example.net'])
  })

  test('any domain is answered; mode none serves no policy; no IMAP means no profile', async () => {
    const r = await call('/mail/config-v1.1.xml', 'http://autoconfig.any.test/mail/config-v1.1.xml')
    assert.equal(r.status, 200)
    assert.match(await r.text(), /<displayName>any\.test<\/displayName>/)
    assert.equal(
      (await call('/.well-known/mta-sts.txt', 'http://mta-sts.any.test/.well-known/mta-sts.txt')).status,
      404,
    )
    assert.equal((await call('/mobileconfig', 'http://x.test/mobileconfig?email=a@any.test')).status, 404)
    const pox = await call('/autodiscover', 'http://x.test/autodiscover/autodiscover.xml')
    assert.equal(pox.status, 200)
  })

  test('the Apple profile: unsigned without a certificate, signed for [main] host with one; a signing failure warns once', async () => {
    const withImap: ClientSettings = { ...settings, imap: { host: 'mx.example.org', port: 993, tls: 'implicit' } }
    const warnings: string[] = []
    const mountsFor = (certificate?: CertificateSource) =>
      autoconfigMounts(() => withImap, { certificate, log: { warn: (m) => warnings.push(m) } })
    const get = async (m: ReturnType<typeof autoconfigMounts>): Promise<Response> => {
      const mount = m.find((x) => x.prefix === '/mobileconfig')
      assert.ok(mount)
      return mount.handle(new Request('http://x.test/mobileconfig?email=a@any.test'), undefined)
    }
    const unsigned = await (await get(mountsFor())).text()
    assert.match(unsigned, /^<\?xml/)
    assert.deepEqual(warnings, [])

    const asked: string[] = []
    const signed = await get(
      mountsFor(async (host) => {
        asked.push(host)
        return { key: chain.keyPem, cert: chain.chainPem, names: [], notAfter: 0 }
      }),
    )
    assert.equal(verifyProfile(Buffer.from(await signed.arrayBuffer())), unsigned)
    assert.deepEqual(asked, ['mx.example.org'])
    assert.deepEqual(warnings, [])

    const failing = mountsFor(async () => {
      throw new Error('bad key')
    })
    assert.equal(await (await get(failing)).text(), unsigned)
    assert.equal(await (await get(failing)).text(), unsigned)
    assert.deepEqual(warnings, ['mobileconfig served unsigned: bad key'])
  })

  test('POX without a body is an invalid request', async () => {
    const m = mounts.find((x) => x.prefix === '/autodiscover')
    const r = await m?.handle(new Request('http://x.test/autodiscover/autodiscover.xml', { method: 'POST' }), undefined)
    assert.match((await r?.text()) ?? '', /<ErrorCode>600/)
  })
})
