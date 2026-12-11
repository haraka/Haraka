import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MxHost } from '#queue'
import {
  basePolicy,
  filterMx,
  hostList,
  hostPolicy,
  raiseTls,
  type StsPolicy,
  TlsReportCollector,
  type TlsSettings,
} from '../../src/outbound/index.ts'

const settings: TlsSettings = {
  mode: 'opportunistic',
  verifyDomains: ['bank.test'],
  noTlsDomains: ['old.test'],
  mtaSts: true,
  minVersion: 'TLSv1.2',
}
const sts = (mode: StsPolicy['mode']): StsPolicy => ({
  id: 'p1',
  mode,
  mx: ['mx.example.test', '*.example.test'],
  maxAge: 3600,
  fetchedAt: 0,
  text: ['version: STSv1'],
})
const mx = (exchange: string): MxHost => ({ exchange, priority: 10, port: 25, lmtp: false, fromDns: true })

describe('basePolicy: strictest wins (06 M9)', () => {
  it('starts from the operator mode and per-domain lists', () => {
    const p = basePolicy('x.test', settings, null, false)
    assert.deepEqual(
      [p.mode, p.fallbackToCleartext, p.source, p.minVersion],
      ['opportunistic', true, 'config:outbound.ini', 'TLSv1.2'],
    )
    const bank = basePolicy('BANK.test', settings, null, false)
    assert.deepEqual([bank.mode, bank.source], ['verify', 'config:verify_domains'])
    const none = basePolicy('old.test', settings, null, false)
    assert.deepEqual([none.mode, none.fallbackToCleartext, none.source], ['none', false, 'config:no_tls_domains'])
    assert.equal(basePolicy('x.test', { ...settings, minVersion: undefined }, null, false).minVersion, undefined)
  })

  it('an MTA-STS enforce policy beats every operator mode and allows no fallback', () => {
    for (const d of ['x.test', 'bank.test', 'old.test']) {
      const p = basePolicy(d, settings, sts('enforce'), false)
      assert.deepEqual(
        [p.mode, p.source, p.fallbackToCleartext, p.mtaSts?.mode],
        ['mta-sts', 'mta-sts', false, 'enforce'],
      )
    }
  })

  it('an MTA-STS testing policy only replaces a weaker mode and keeps fallback', () => {
    const p = basePolicy('x.test', settings, sts('testing'), false)
    assert.deepEqual([p.mode, p.fallbackToCleartext], ['mta-sts', true])
    assert.equal(basePolicy('bank.test', settings, sts('testing'), false).mode, 'verify')
    assert.equal(basePolicy('x.test', settings, sts('none'), false).mode, 'opportunistic')
    assert.equal(basePolicy('x.test', { ...settings, mtaSts: false }, sts('enforce'), false).mode, 'opportunistic')
  })

  it('raiseTls: a mode with cleartext fallback gives way to a mandatory one; a stricter mode stays', () => {
    const opp = basePolicy('x.test', settings, null, false)
    const raised = raiseTls(opp, 'required', 'v3:force_tls')
    assert.deepEqual([raised.mode, raised.source, raised.fallbackToCleartext], ['required', 'v3:force_tls', false])
    assert.equal(raiseTls(basePolicy('old.test', settings, null, false), 'required', 'x').mode, 'required')
    assert.equal(raiseTls(basePolicy('x.test', settings, sts('testing'), false), 'required', 'x').mode, 'required')
    const enforce = basePolicy('x.test', settings, sts('enforce'), false)
    assert.equal(raiseTls(enforce, 'verify', 'x'), enforce)
    assert.equal(raiseTls(raised, 'verify', 'x').mode, 'verify')
  })

  it('required: no cleartext fallback; MTA-STS testing does not weaken it; REQUIRETLS raises it to verify', () => {
    const required = { ...settings, mode: 'required' } as const
    const p = basePolicy('x.test', required, null, false)
    assert.deepEqual([p.mode, p.fallbackToCleartext], ['required', false])
    const testing = basePolicy('x.test', required, sts('testing'), false)
    assert.deepEqual([testing.mode, testing.fallbackToCleartext, testing.mtaSts?.mode], ['required', false, 'testing'])
    assert.equal(basePolicy('x.test', required, sts('enforce'), false).mode, 'mta-sts')
    assert.equal(basePolicy('x.test', required, null, true).mode, 'verify')
    assert.equal(basePolicy('bank.test', required, null, false).mode, 'verify')
  })

  it('REQUIRETLS needs at least verify and never falls back (RFC 8689)', () => {
    const p = basePolicy('old.test', settings, null, true)
    assert.deepEqual([p.mode, p.requireTls, p.source, p.fallbackToCleartext], ['verify', true, 'requiretls', false])
    assert.equal(basePolicy('x.test', settings, sts('enforce'), true).mode, 'mta-sts')
  })
})

describe('hostPolicy: v3 tls.ini host lists and a get_mx tls, per MX address (v3 #3677)', () => {
  const lists = { verify: hostList(['mx.bank.test', '192.0.2.0/24']), noTls: hostList(['Old.MX.test', '2001:db8::1']) }
  const floor = basePolicy('x.test', settings, null, false)
  const at = (host: MxHost, ip = '198.51.100.1', policy = floor) => hostPolicy(policy, lists, host, ip)

  it('verify hosts match the MX name or address and raise any policy with fallback to verify', () => {
    assert.deepEqual(
      [at(mx('MX.bank.test')).mode, at(mx('mx.bank.test')).source, at(mx('a.test'), '192.0.2.7').mode],
      ['verify', 'config:verify_hosts', 'verify'],
    )
    assert.equal(at(mx('mx.bank.test'), '1.1.1.1', basePolicy('old.test', settings, null, false)).mode, 'verify')
    const enforce = basePolicy('x.test', settings, sts('enforce'), false)
    assert.equal(at(mx('mx.bank.test'), '1.1.1.1', enforce), enforce)
  })

  it('no-TLS hosts lower only the outbound.ini floor; verify hosts win', () => {
    const lowered = at(mx('old.mx.test'))
    assert.deepEqual(
      [lowered.mode, lowered.source, lowered.fallbackToCleartext],
      ['none', 'config:no_tls_hosts', false],
    )
    assert.equal(at(mx('a.test'), '2001:db8::1').mode, 'none')
    assert.equal(at(mx('old.mx.test'), '192.0.2.1').mode, 'verify')
    for (const p of [
      basePolicy('bank.test', settings, null, false),
      basePolicy('x.test', settings, sts('testing'), false),
      basePolicy('x.test', settings, null, true),
    ]) {
      assert.equal(at(mx('old.mx.test'), '1.1.1.1', p), p)
    }
  })

  it("a get_mx answer's tls replaces the outbound.ini floor for that MX; the lists win over it", () => {
    const withTls = (tls: NonNullable<MxHost['tls']>, exchange = 'a.test') => ({ ...mx(exchange), tls })
    const required = at(withTls('required'))
    assert.deepEqual([required.mode, required.source, required.fallbackToCleartext], ['required', 'get_mx', false])
    assert.deepEqual(
      [
        at(withTls('opportunistic'), '1.1.1.1', basePolicy('x.test', { ...settings, mode: 'verify' }, null, false))
          .fallbackToCleartext,
      ],
      [true],
    )
    assert.equal(at(withTls('none', 'mx.bank.test')).mode, 'verify')
    assert.equal(at(withTls('required', 'old.mx.test')).mode, 'none')
    assert.equal(at(withTls('opportunistic')), floor)
    const bank = basePolicy('bank.test', settings, null, false)
    assert.equal(at(withTls('none'), '1.1.1.1', bank), bank)
    assert.equal(hostPolicy(floor, undefined, withTls('none'), '1.1.1.1').mode, 'none')
  })

  it('reads names case-insensitively and rejects a bad prefix', () => {
    assert.ok(hostList(['MX.Example.TEST']).names.has('mx.example.test'))
    assert.throws(() => hostList(['192.0.2.0/99']))
  })
})

describe('filterMx (RFC 8461 §4.1)', () => {
  const hosts = [mx('mx.example.test'), mx('a.example.test'), mx('evil.test')]
  it('drops unlisted MX hosts under enforce', () => {
    const r = filterMx(basePolicy('example.test', settings, sts('enforce'), false), hosts)
    assert.deepEqual(
      r.hosts.map((h) => h.exchange),
      ['mx.example.test', 'a.example.test'],
    )
    assert.deepEqual(r.unlisted, ['evil.test'])
  })
  it('keeps them under testing and without a policy', () => {
    assert.equal(filterMx(basePolicy('example.test', settings, sts('testing'), false), hosts).hosts.length, 3)
    assert.equal(filterMx(basePolicy('example.test', settings, null, false), hosts).unlisted.length, 0)
  })
})

describe('TlsReportCollector (RFC 8460)', () => {
  it('counts sessions per policy and groups failure details', () => {
    const c = new TlsReportCollector(Date.UTC(2026, 10, 29))
    const policy = basePolicy('example.test', settings, sts('enforce'), false)
    const at = { at: 1, mx: 'mx.example.test', ip: '192.0.2.1', policy: 'mta-sts' as const }
    c.record({ domain: 'example.test', policy, policyText: ['version: STSv1'], attempt: { ...at, result: 'success' } })
    c.record({ domain: 'example.test', policy, attempt: { ...at, result: 'success' } })
    const fail = { ...at, result: 'failure' as const, failure: 'certificate-expired' as const }
    c.record({ domain: 'example.test', policy, attempt: fail, sendingIp: '198.51.100.1' })
    c.record({ domain: 'example.test', policy, attempt: fail })
    c.record({ domain: 'example.test', policy, attempt: { ...at, result: 'failure' } })
    c.record({ domain: 'plain.test', policy: null, attempt: { ...at, result: 'cleartext' } })
    c.record({
      domain: 'plain.test',
      policy: null,
      attempt: { ...at, result: 'cleartext', failure: 'starttls-not-supported' },
    })
    assert.deepEqual(c.domains(), ['example.test', 'plain.test'])
    const r = c.report('example.test', { name: 'Haraka', contact: 'postmaster@out.test' }, Date.UTC(2026, 10, 30))
    assert.equal(r['date-range']['start-datetime'], '2026-11-29T00:00:00.000Z')
    assert.equal(r['date-range']['end-datetime'], '2026-11-30T00:00:00.000Z')
    assert.match(r['report-id'], /example\.test/)
    const [p] = r.policies
    assert.deepEqual(p?.policy, {
      'policy-type': 'sts',
      'policy-string': ['version: STSv1'],
      'policy-domain': 'example.test',
      'mx-host': ['mx.example.test', '*.example.test'],
    })
    assert.deepEqual(p?.summary, { 'total-successful-session-count': 2, 'total-failure-session-count': 3 })
    assert.deepEqual(p?.['failure-details'], [
      {
        'result-type': 'certificate-expired',
        'sending-mta-ip': '198.51.100.1',
        'receiving-mx-hostname': 'mx.example.test',
        'receiving-ip': '192.0.2.1',
        'failed-session-count': 2,
      },
      {
        'result-type': 'validation-failure',
        'receiving-mx-hostname': 'mx.example.test',
        'receiving-ip': '192.0.2.1',
        'failed-session-count': 1,
      },
    ])
    const plain = c.report('plain.test', { name: 'H', contact: 'c' })
    assert.equal(plain.policies[0]?.policy['policy-type'], 'no-policy-found')
    assert.equal(plain.policies[0]?.summary['total-failure-session-count'], 1)
    assert.deepEqual(c.report('none.test', { name: 'H', contact: 'c' }).policies, [])
    c.reset()
    assert.deepEqual(c.domains(), [])
    assert.ok(new TlsReportCollector().report('x', { name: 'H', contact: 'c' }))
  })
})
