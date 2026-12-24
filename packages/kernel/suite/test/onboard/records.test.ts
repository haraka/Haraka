import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, test } from 'node:test'
import {
  domainRecords,
  dkimPublicKey,
  type DkimKeyFile,
  tlsaValue,
  zoneFile,
  zoneTxt,
} from '../../src/onboard/index.ts'
import { generateKeyPairSync } from 'node:crypto'
import { client, onboardConfig } from './support.ts'

const NO_TEXT = { code: 'purpose.mx', params: {} }
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
const key = (selector: string, state: DkimKeyFile['state']): DkimKeyFile => ({
  domain: 'example.test',
  selector,
  algorithm: 'rsa-sha256',
  bits: 2048,
  state,
  createdAt: 0,
  publicKey: dkimPublicKey(rsa),
})
const cert = fs.readFileSync(new URL('../../../../../conformance/outbound/fixtures/mx.pem', import.meta.url), 'utf8')

describe('domain records', () => {
  test('defaults: one MX to config/me, SPF mx, DKIM, DMARC, MTA-STS, TLS-RPT, SRV, autoconfig', () => {
    const records = domainRecords({
      domain: 'Example.Test',
      me: 'mail.example.test',
      config: onboardConfig(),
      client: client(),
      dkim: [
        key('r1', 'active'),
        key('r2', 'pending'),
        key('r0', 'retired'),
        { ...key('rk', 'retired'), keepUntil: Date.UTC(2026, 11, 14) },
        { ...key('rx', 'retired'), keepUntil: Date.UTC(2026, 11, 7) },
      ],
      now: Date.UTC(2026, 11, 7),
    })
    const by = new Map(records.map((r) => [r.id, r]))
    assert.equal(by.get('mx')?.value, '10 mail.example.test')
    assert.equal(by.get('mx')?.name, 'example.test')
    assert.equal(by.get('spf')?.value, 'v=spf1 mx -all')
    assert.match(by.get('dkim:r1')?.value as string, /^v=DKIM1; k=rsa; p=MIIB/)
    assert.equal(by.get('dkim:r1')?.required, true)
    assert.equal(by.get('dkim:r2')?.required, false)
    assert.equal(by.has('dkim:r0'), false)
    // a retired key's record stays until mail signed with it has been verified
    assert.equal(by.get('dkim:rk')?.required, true)
    assert.match(by.get('dkim:rk')?.purpose as string, /keep it until 2026-12-14T00:00:00\.000Z/)
    assert.equal(by.has('dkim:rx'), false)
    assert.equal(by.get('dmarc')?.value, 'v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:postmaster@example.test')
    assert.match(by.get('mta-sts')?.value as string, /^v=STSv1; id=[0-9a-f]{20}$/)
    assert.equal(by.get('mta-sts-host')?.value, 'mail.example.test')
    assert.equal(by.get('tls-rpt')?.value, 'v=TLSRPTv1; rua=mailto:postmaster@example.test')
    assert.equal(by.get('srv:submissions')?.value, '0 1 465 mail.example.test')
    assert.equal(by.get('srv:submission')?.value, '0 1 587 mail.example.test')
    assert.equal(by.get('srv:imaps')?.value, '0 1 993 mail.example.test')
    assert.equal(by.get('srv:imap')?.value, '0 0 0 .')
    assert.equal(by.has('srv:pop3s'), false)
    assert.equal(by.get('srv:jmap')?.value, '0 1 443 mail.example.test')
    assert.equal(by.get('autoconfig')?.name, 'autoconfig.example.test')
    assert.equal(by.get('autodiscover')?.type, 'CNAME')
    assert.equal(by.get('srv:autodiscover')?.value, '0 1 443 mail.example.test')
    for (const kind of ['caldav', 'carddav']) {
      assert.equal(by.get(`srv:${kind}s`)?.name, `_${kind}s._tcp.example.test`)
      assert.equal(by.get(`srv:${kind}s`)?.value, '0 1 443 mail.example.test')
      assert.equal(by.get(`txt:${kind}s`)?.name, `_${kind}s._tcp.example.test`)
      assert.equal(by.get(`txt:${kind}s`)?.value, 'path=/dav/')
      assert.equal(by.get(`srv:${kind}`)?.value, '0 0 0 .')
    }
    assert.ok(records.every((r) => r.ttl === 3600))
    assert.equal(by.has('a:mail.example.test:192.0.2.1'), false)
  })

  test('addresses, several MX hosts, includes, DANE, POP3, STARTTLS-only IMAP, MTA-STS off', () => {
    const records = domainRecords({
      domain: 'example.test',
      me: 'mail.example.test',
      config: onboardConfig({
        main: {
          mx: 'mx1.example.test,mx2.example.test',
          ipv4: '192.0.2.1',
          ipv6: '2001:db8::1',
          ttl: '300',
          report_address: 'reports@example.net',
        },
        spf: { all: '~all', include: 'spf.relay.test' },
        dmarc: { policy: 'reject' },
        dane: { enabled: 'true' },
      }),
      client: client({
        main: { host: 'mail.example.test' },
        imap: { tls: 'starttls', port: '143' },
        pop3: { enabled: 'true', tls: 'starttls', port: '110' },
        submission: { enabled: 'false' },
        jmap: { url: 'https://jmap.example.test:8443/.well-known/jmap' },
        dav: { url: 'http://dav.example.test:8080/groupware' },
        mta_sts: { mode: 'none' },
      }),
      dkim: [],
      certificates: new Map([['mx1.example.test', cert]]),
    })
    const by = new Map(records.map((r) => [r.id, r]))
    assert.equal(by.get('mx')?.value, '10 mx1.example.test')
    assert.equal(by.get('mx:mx2.example.test')?.value, '20 mx2.example.test')
    assert.equal(by.get('spf')?.value, 'v=spf1 ip4:192.0.2.1 ip6:2001:db8::1 include:spf.relay.test ~all')
    assert.equal(by.get('a:mx1.example.test:192.0.2.1')?.type, 'A')
    assert.equal(by.get('aaaa:mail.example.test:2001:db8::1')?.type, 'AAAA')
    assert.match(by.get('dmarc')?.value as string, /p=reject; .*rua=mailto:reports@example\.net/)
    assert.equal(by.has('mta-sts'), false)
    assert.equal(by.get('srv:imap')?.value, '0 1 143 mail.example.test')
    assert.equal(by.get('srv:pop3')?.value, '0 1 110 mail.example.test')
    assert.equal(by.has('srv:submissions'), false)
    assert.equal(by.get('srv:submission')?.value, '0 1 587 mail.example.test')
    assert.equal(by.get('srv:jmap')?.value, '0 1 8443 jmap.example.test')
    assert.equal(by.get('srv:caldav')?.value, '0 1 8080 dav.example.test')
    assert.equal(by.get('txt:carddav')?.value, 'path=/groupware/')
    assert.equal(by.has('srv:caldavs'), false)
    assert.equal(by.get('tlsa:mx1.example.test')?.name, '_25._tcp.mx1.example.test')
    assert.equal(by.get('tlsa:mx1.example.test')?.value, tlsaValue(cert))
    assert.match(tlsaValue(cert), /^3 1 1 [0-9a-f]{64}$/)
    assert.equal(by.has('tlsa:mx2.example.test'), false)
    assert.ok(records.every((r) => r.ttl === 300))
  })

  test('POP3 over TLS and no JMAP', () => {
    const records = domainRecords({
      domain: 'example.test',
      me: 'mail.example.test',
      config: onboardConfig(),
      client: client({
        pop3: { enabled: 'true' },
        imap: { enabled: 'false' },
        jmap: { enabled: 'false' },
        dav: { enabled: 'false' },
      }),
      dkim: [],
    })
    const ids = records.map((r) => r.id)
    assert.ok(!ids.some((id) => id.includes('dav')))
    assert.ok(ids.includes('srv:pop3s') && ids.includes('srv:pop3'))
    assert.ok(!ids.includes('srv:imaps') && !ids.includes('srv:jmap'))
  })

  test('zone-file form: quoted 255-byte TXT strings, trailing dots on host names', () => {
    const long = `v=DKIM1; k=rsa; p=${'A'.repeat(400)}`
    const split = zoneTxt(long)
    assert.equal(split.split('" "').length, 2)
    assert.equal(zoneTxt('a"b\\c'), '"a\\"b\\\\c"')
    const zone = zoneFile([
      {
        id: 'mx',
        type: 'MX',
        name: 'example.test',
        value: '10 mail.example.test',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: true,
      },
      {
        id: 'spf',
        type: 'TXT',
        name: 'example.test',
        value: 'v=spf1 mx -all',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: true,
      },
      {
        id: 'a',
        type: 'A',
        name: 'mail.example.test',
        value: '192.0.2.1',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: true,
      },
      {
        id: 'srv:imaps',
        type: 'SRV',
        name: '_imaps._tcp.example.test',
        value: '0 1 993 mail.example.test',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: false,
      },
      {
        id: 'srv:imap',
        type: 'SRV',
        name: '_imap._tcp.example.test',
        value: '0 0 0 .',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: false,
      },
      {
        id: 'autoconfig',
        type: 'CNAME',
        name: 'autoconfig.example.test',
        value: 'mail.example.test',
        ttl: 60,
        purpose: '',
        purposeText: NO_TEXT,
        required: false,
      },
    ])
    assert.equal(
      zone,
      'example.test. 60 IN MX 10 mail.example.test.\n' +
        'example.test. 60 IN TXT "v=spf1 mx -all"\n' +
        'mail.example.test. 60 IN A 192.0.2.1\n' +
        '_imaps._tcp.example.test. 60 IN SRV 0 1 993 mail.example.test.\n' +
        '_imap._tcp.example.test. 60 IN SRV 0 0 0 .\n' +
        'autoconfig.example.test. 60 IN CNAME mail.example.test.',
    )
  })
})
