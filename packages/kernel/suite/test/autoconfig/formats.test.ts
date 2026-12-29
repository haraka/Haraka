import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from 'haraka/core'
import plist from 'plist'
import {
  autodiscoverXml,
  type ClientSettings,
  davSettings,
  escapeXml,
  loadClientSettings,
  mobileconfig,
  mozillaConfig,
  nameUuid,
  parseAddress,
  parsePoxRequest,
} from '../../src/autoconfig/index.ts'

const pop3Only: ClientSettings = {
  host: 'mx.example.org',
  name: 'Ex & Co',
  httpsPort: 443,
  imap: null,
  pop3: { host: 'pop.example.org', port: 110, tls: 'starttls' },
  submission: [{ host: 'mx.example.org', port: 587, tls: 'starttls' }],
  jmap: null,
  dav: null,
  mtaSts: { mode: 'testing', maxAge: 86_400, mx: ['mx.example.org'] },
}

test('XML escaping covers every special character', () => {
  assert.equal(escapeXml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;')
})

test('POP3-only STARTTLS settings in each format', () => {
  const moz = mozillaConfig(pop3Only, 'example.org')
  assert.match(moz, /<displayName>Ex &amp; Co<\/displayName>/)
  assert.match(moz, /<incomingServer type="pop3">[\s\S]*<socketType>STARTTLS/)
  assert.doesNotMatch(moz, /type="imap"/)
  const pox = autodiscoverXml(pop3Only, 'a@example.org')
  assert.match(pox, /<Type>POP3<\/Type>[\s\S]*<Encryption>TLS<\/Encryption>/)
  assert.doesNotMatch(pox, /<Type>IMAP/)
  const profile = mobileconfig(pop3Only, 'a@example.org') as string
  assert.match(profile, /<string>EmailTypePOP<\/string>/)
  assert.match(profile, /<string>Ex &amp; Co<\/string>/)
  assert.equal(
    autodiscoverXml({ ...pop3Only, pop3: null, submission: [] }, 'a@example.org').includes('<Protocol>'),
    false,
  )
  assert.equal(mobileconfig({ ...pop3Only, submission: [] }, 'a@example.org'), null)
})

test('DAV settings: the context path in its parts; http is allowed for development, other schemes are not', () => {
  assert.deepEqual(davSettings('https://Mail.Example.org/dav'), {
    url: 'https://mail.example.org/dav/',
    host: 'mail.example.org',
    port: 443,
    path: '/dav/',
    secure: true,
  })
  assert.deepEqual(davSettings('http://127.0.0.1:21080/dav/'), {
    url: 'http://127.0.0.1:21080/dav/',
    host: '127.0.0.1',
    port: 21080,
    path: '/dav/',
    secure: false,
  })
  assert.equal(davSettings('http://h.example.org/').port, 80)
  assert.throws(() => davSettings('ftp://h.example.org/dav/'), /not http/)
})

test('one profile sets up mail, calendars and contacts: valid plist, unique UUIDs', () => {
  const s = { ...pop3Only, imap: { host: 'mx.example.org', port: 993, tls: 'implicit' as const } }
  const withDav = { ...s, dav: davSettings('https://dav.example.org:8443/dav/') }
  const profile = plist.parse(mobileconfig(withDav, 'a@example.org') as string) as Record<string, unknown> & {
    PayloadContent: Record<string, unknown>[]
  }
  assert.equal(profile.PayloadType, 'Configuration')
  const [mail, caldav, carddav] = profile.PayloadContent
  assert.equal(mail?.PayloadType, 'com.apple.mail.managed')
  assert.deepEqual(caldav, {
    PayloadType: 'com.apple.caldav.account',
    PayloadVersion: 1,
    PayloadIdentifier: `org.example.caldav.${nameUuid('a@example.org/caldav')}`,
    PayloadUUID: nameUuid('a@example.org/caldav'),
    PayloadDisplayName: 'Ex & Co calendars',
    CalDAVAccountDescription: 'Ex & Co calendars',
    CalDAVHostName: 'dav.example.org',
    CalDAVPort: 8443,
    CalDAVUseSSL: true,
    CalDAVPrincipalURL: 'https://dav.example.org:8443/dav/',
    CalDAVUsername: 'a@example.org',
  })
  assert.equal(carddav?.PayloadType, 'com.apple.carddav.account')
  assert.equal(carddav?.CardDAVUsername, 'a@example.org')
  const uuids = [profile.PayloadUUID, ...profile.PayloadContent.map((p) => p.PayloadUUID)]
  assert.equal(new Set(uuids).size, 4)
  const davOnly = plist.parse(mobileconfig({ ...withDav, submission: [] }, 'a@example.org') as string) as {
    PayloadContent: { PayloadType: string }[]
  }
  assert.deepEqual(
    davOnly.PayloadContent.map((p) => p.PayloadType),
    ['com.apple.caldav.account', 'com.apple.carddav.account'],
  )
  const moz = mozillaConfig(withDav, 'example.org')
  assert.match(moz, /<calendar type="caldav">\s*<username>%EMAILADDRESS%<\/username>\s*<authentication>http-basic</)
  assert.doesNotMatch(mozillaConfig(s, 'example.org'), /addressBook/)
})

test('stable name UUIDs are RFC 4122-shaped', () => {
  const u = nameUuid('a@example.org')
  assert.match(u, /^[0-9A-F]{8}-[0-9A-F]{4}-8[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/)
  assert.equal(nameUuid('a@example.org'), u)
  assert.notEqual(nameUuid('b@example.org'), u)
})

test('address parsing', () => {
  assert.deepEqual(parseAddress(' Alice@Example.ORG '), { local: 'Alice', domain: 'example.org' })
  assert.deepEqual(parseAddress('anna@BÜCHER.example'), { local: 'anna', domain: 'xn--bcher-kva.example' })
  assert.deepEqual(parseAddress('a@mail.example.xn--zckzah'), { local: 'a', domain: 'mail.example.xn--zckzah' })
  assert.equal(parseAddress(null), null)
  assert.equal(parseAddress(`${'a'.repeat(250)}@x.org`), null)
  assert.equal(parseAddress('a@localhost'), null)
  assert.equal(parseAddress('a"b@example.org'), null)
})

test('POX requests with prefixed tags; missing fields are null', () => {
  assert.deepEqual(parsePoxRequest('<a:Request><a:EMailAddress> x@y.org </a:EMailAddress></a:Request>'), {
    email: 'x@y.org',
    schema: null,
  })
  // the first element whose next tag closes it; an unclosed one is skipped
  assert.equal(parsePoxRequest('<EMailAddress>a<b/><EMailAddress>c@d.org</EMailAddress>').email, 'c@d.org')
  assert.equal(parsePoxRequest('<EMailAddress> tail').email, null)
  // cubic before: one regex over the whole element backtracked through every split of the white space
  const ws = '\t'.repeat(30_000)
  assert.equal(parsePoxRequest(`<EMailAddress>${ws}${ws}<EMailAddress></EMailAddress>`).email, '')
})

test('autoconfig.ini hot-reloads into the settings', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoconfig-ini-'))
  await fs.writeFile(path.join(dir, 'autoconfig.ini'), '[main]\nhost=one.example.org\n')
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const log = createLogger({ sinks: [] }, { scope: 'config' })
  const config = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  const settings = await loadClientSettings({ config, me: 'me.example.org' })
  assert.equal(settings().host, 'one.example.org')
  await fs.writeFile(path.join(dir, 'autoconfig.ini'), '[main]\nhost=two.example.org\n[submission]\nport=587\n')
  await config.reload('autoconfig.ini')
  assert.equal(settings().host, 'two.example.org')
  assert.deepEqual(settings().submission, [{ host: 'two.example.org', port: 587, tls: 'implicit' }])
  const profile = mobileconfig({ ...settings(), name: '' }, 'a@example.org') as string
  assert.match(profile, /<string>EmailTypeIMAP<\/string>/)
  assert.match(profile, /<key>PayloadDisplayName<\/key>\s*<string>example\.org<\/string>/)
})
