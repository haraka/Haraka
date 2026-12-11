import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { X509Certificate } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { quickstart, type QuickstartResult } from '#suite/bundle/index'
import { dnsServiceRef } from 'haraka/core'
import { selfSignedCertificate } from '#suite/onboard/index'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import plist from 'plist'
import { createDAVClient } from 'tsdav'
import { type Zone, type ZoneResolver, zoneResolver } from '../outbound/fake-dns.ts'

// Calendars and contacts set up from a bare address, as clients do it (RFC 6764 §6): SRV + TXT from the records
// quickstart printed, or the domain itself when there is no SRV, then the well-known redirect and
// DAV:current-user-principal. tsdav (MIT) is the client. Run: node --test conformance/e2e/dav.test.ts
const DOMAIN = 'example.test'
const HOST = `mail.${DOMAIN}`
const ADMIN = { user: `admin@${DOMAIN}`, pass: 'admin-password-1' }
const CAROL = { user: `carol@${DOMAIN}`, pass: 'carol-password-dav-1' }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-e2e-dav-'))
const root = path.join(tmp, 'install')
let server: Server
let ca: string
let installed: QuickstartResult
let dns: ZoneResolver

/** The SRV and TXT records quickstart printed, as the resolver's zone. */
function zoneOf(result: QuickstartResult): Zone {
  const zone: Record<
    string,
    { TXT?: string[]; SRV?: { priority: number; weight: number; port: number; name: string }[] }
  > = {}
  for (const r of result.records) {
    const entry = zone[r.name] ?? {}
    zone[r.name] = entry
    if (r.type === 'TXT') entry.TXT = [...(entry.TXT ?? []), r.value]
    if (r.type === 'SRV') {
      const [priority, weight, port, name] = r.value.split(' ')
      entry.SRV = [
        ...(entry.SRV ?? []),
        {
          priority: Number(priority),
          weight: Number(weight),
          port: Number(port),
          name: name === '.' ? '' : String(name),
        },
      ]
    }
  }
  return zone
}

/**
 * The network as the clients see it: every host name and port reaches this server's HTTPS listener, verified
 * against the install's certificate under the URL's host name. Redirects are returned, never followed.
 */
const network: typeof fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const method = init.method ?? 'GET'
  const headers = Object.fromEntries(new Headers(init.headers))
  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: server.http?.port,
        servername: url.hostname,
        ca,
        method,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers, host: url.host },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const status = res.statusCode as number
          const h = new Headers()
          for (let i = 0; i < res.rawHeaders.length; i += 2)
            h.append(res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string)
          const empty = method === 'HEAD' || status === 204 || status === 304
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: h }))
        })
      },
    )
    req.on('error', reject)
    req.end(typeof init.body === 'string' ? init.body : undefined)
  })
}

/** RFC 6764 §6 steps 2–3: the service URL a client starts from for an address. */
async function bootstrap(address: string, kind: 'caldav' | 'carddav'): Promise<string> {
  const domain = address.slice(address.lastIndexOf('@') + 1)
  const name = `_${kind}s._tcp.${domain}`
  const srv = (await dns.resolve(name, 'SRV')).records.filter((r) => r.name !== '')
  if (srv.length === 0) return `https://${domain}/.well-known/${kind}`
  const best = srv.toSorted((a, b) => a.priority - b.priority)[0] as (typeof srv)[number]
  const txt = (await dns.resolve(name, 'TXT')).records.find((t) => t.startsWith('path='))
  return `https://${best.name}${best.port === 443 ? '' : `:${best.port}`}${txt ? txt.slice(5) : `/.well-known/${kind}`}`
}

const davClient = (serverUrl: string, who: { user: string; pass: string }, type: 'caldav' | 'carddav') =>
  createDAVClient({
    serverUrl,
    credentials: { username: who.user, password: who.pass },
    authMethod: 'Basic',
    defaultAccountType: type,
    fetch: network,
  })

async function api(method: string, p: string, bearer: string | null, body?: unknown) {
  const res = await network(`https://${HOST}${p}`, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

const token = async (who: { user: string; pass: string }) => {
  const r = await api('POST', '/auth/token', null, { username: who.user, password: who.pass })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.access_token as string
}

before(async () => {
  installed = await quickstart(
    { domain: DOMAIN, dir: root, ports: 'ephemeral', ipv4: ['127.0.0.1'], password: ADMIN.pass },
    // the domain's own name too: without SRV records clients connect to https://<domain>/ (RFC 6764 §6 step 2)
    {
      certificate: (names) => selfSignedCertificate([...names, DOMAIN]),
      dns: null,
      out: () => {},
      buildUi: async () => ({ built: [], notices: [] }),
    },
  )
  ca = fs.readFileSync(path.join(root, 'config', 'tls_cert.pem'), 'utf8')
  dns = zoneResolver(zoneOf(installed))
  server = await createServer({
    config: { dir: path.join(root, 'config') },
    log: { sinks: [{ format: 'json', write: () => {} }] },
    services: [{ ref: dnsServiceRef, impl: dns }],
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('calendars and contacts from a bare address', () => {
  test('SRV + TXT lead to the context path; tsdav finds the default calendar and address book', async () => {
    const caldav = await bootstrap(ADMIN.user, 'caldav')
    assert.equal(caldav, `https://${HOST}/dav/`)
    assert.equal(await bootstrap(ADMIN.user, 'carddav'), `https://${HOST}/dav/`)
    const calendars = await (await davClient(caldav, ADMIN, 'caldav')).fetchCalendars()
    assert.deepEqual(
      calendars.map((c) => c.displayName),
      ['Calendar'],
    )
    assert.match(calendars[0]?.url as string, new RegExp(`^https://${HOST}/dav/calendars/[^/]+/default/$`))
    const books = await (await davClient(caldav, ADMIN, 'carddav')).fetchAddressBooks()
    assert.deepEqual(
      books.map((b) => b.displayName),
      // store.ini [sharing] directory_book is on by default
      ['Contacts', 'Directory'],
    )
  })

  test('without SRV records the client tries the domain: the well-known redirect still gets it there', async () => {
    dns.set({})
    try {
      const start = await bootstrap(ADMIN.user, 'caldav')
      assert.equal(start, `https://${DOMAIN}/.well-known/caldav`)
      const redirect = await network(start, { method: 'PROPFIND', redirect: 'manual' })
      assert.equal(redirect.status, 301)
      assert.equal(redirect.headers.get('location'), '/dav/')
      const client = await davClient(`https://${DOMAIN}/`, ADMIN, 'caldav')
      const [calendar] = await client.fetchCalendars()
      assert.match(calendar?.url as string, new RegExp(`^https://${DOMAIN}/dav/calendars/`))
      const created = await client.createCalendarObject({
        calendar: calendar as NonNullable<typeof calendar>,
        filename: 'e2e.ics',
        iCalString:
          'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//e2e//EN\r\nBEGIN:VEVENT\r\nUID:e2e-1\r\nDTSTAMP:20261130T000000Z\r\n' +
          'DTSTART:20261201T090000Z\r\nDTEND:20261201T100000Z\r\nSUMMARY:e2e\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
      })
      assert.equal(created.status, 201)
    } finally {
      dns.set(zoneOf(installed))
    }
  })

  test('a new account gets its own calendar and address book; DAV logs in with an app password', async () => {
    const operator = await token(ADMIN)
    const made = await api('POST', '/api/v1/directory/principals', operator, {
      name: CAROL.user,
      emails: [CAROL.user],
      password: CAROL.pass,
    })
    assert.equal(made.status, 201, JSON.stringify(made.body))
    const app = await api('POST', '/api/v1/me/app-passwords', await token(CAROL), { label: 'phone', scopes: ['http'] })
    assert.equal(app.status, 201, JSON.stringify(app.body))
    const viaApp = { user: CAROL.user, pass: app.body.secret as string }
    const url = await bootstrap(CAROL.user, 'carddav')
    const books = await (await davClient(url, viaApp, 'carddav')).fetchAddressBooks()
    assert.deepEqual(
      books.map((b) => b.displayName),
      // store.ini [sharing] directory_book is on by default
      ['Contacts', 'Directory'],
    )
    const adminBooks = await (await davClient(url, ADMIN, 'carddav')).fetchAddressBooks()
    assert.notEqual(books[0]?.url, adminBooks[0]?.url)
    const calendars = await (await davClient(url, viaApp, 'caldav')).fetchCalendars()
    assert.deepEqual(
      calendars.map((c) => c.displayName),
      ['Calendar'],
    )
    const basic = Buffer.from(`${CAROL.user}:not-the-password`).toString('base64')
    const wrong = await network(url, { method: 'PROPFIND', headers: { authorization: `Basic ${basic}`, depth: '0' } })
    assert.equal(wrong.status, 401)
  })
})

describe('one-step client setup files', () => {
  test('the Apple profile: signed with the TLS certificate, a valid plist with mail, CalDAV and CardDAV payloads, unique UUIDs', async () => {
    const res = await network(`https://${HOST}/mobileconfig?email=${ADMIN.user}`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/x-apple-aspen-config')
    // CMS over the plist, signed with the install's certificate: the signature verifies, and the certificate it
    // carries is `ca`, the one this test's clients trust (the self-signed install certificate is no CA to chain to)
    const file = path.join(tmp, 'profile.mobileconfig')
    const certs = path.join(tmp, 'profile-certs.pem')
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
    const verified = spawnSync(
      'openssl',
      ['cms', '-verify', '-inform', 'DER', '-in', file, '-noverify', '-certsout', certs],
      { encoding: 'utf8' },
    )
    assert.equal(verified.status, 0, verified.stderr)
    assert.match(verified.stderr, /Verification successful/)
    assert.ok(new X509Certificate(fs.readFileSync(certs)).raw.equals(new X509Certificate(ca).raw))
    const profile = plist.parse(verified.stdout) as Record<string, unknown> & {
      PayloadContent: Record<string, string | number | boolean>[]
    }
    assert.equal(profile.PayloadType, 'Configuration')
    assert.deepEqual(
      profile.PayloadContent.map((p) => p.PayloadType),
      ['com.apple.mail.managed', 'com.apple.caldav.account', 'com.apple.carddav.account'],
    )
    const uuid = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/
    const uuids = [profile.PayloadUUID, ...profile.PayloadContent.map((p) => p.PayloadUUID)]
    assert.ok(
      uuids.every((u) => uuid.test(String(u))),
      String(uuids),
    )
    assert.equal(new Set(uuids).size, uuids.length)
    const ids = [profile.PayloadIdentifier, ...profile.PayloadContent.map((p) => p.PayloadIdentifier)]
    assert.equal(new Set(ids).size, ids.length)
    const [, cal, card] = profile.PayloadContent as [unknown, Record<string, unknown>, Record<string, unknown>]
    assert.deepEqual(
      [cal.CalDAVHostName, cal.CalDAVPort, cal.CalDAVUseSSL, cal.CalDAVUsername],
      [HOST, 443, true, ADMIN.user],
    )
    assert.deepEqual([card.CardDAVHostName, card.CardDAVUsername], [HOST, ADMIN.user])
    // what the device does with the principal URL: PROPFIND DAV:current-user-principal there
    const books = await (await davClient(String(card.CardDAVPrincipalURL), ADMIN, 'carddav')).fetchAddressBooks()
    assert.equal(books.length, 2)
  })

  test("Thunderbird's config-v1.1.xml names the CalDAV and CardDAV URL", async () => {
    const res = await network(`https://${HOST}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(ADMIN.user)}`)
    const xml = await res.text()
    const url = (kind: string) =>
      new RegExp(`<${kind} type="\\w+">[\\s\\S]*?<serverURL>([^<]+)</serverURL>`).exec(xml)?.[1]
    assert.equal(url('calendar'), `https://${HOST}/dav/`)
    assert.equal(url('addressBook'), `https://${HOST}/dav/`)
    const calendars = await (await davClient(url('calendar') as string, ADMIN, 'caldav')).fetchCalendars()
    assert.equal(calendars.length, 1)
  })
})
