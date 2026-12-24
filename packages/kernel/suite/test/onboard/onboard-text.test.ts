import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { afterEach, before, describe, test } from 'node:test'
import { mtaStsPolicy } from '#autoconfig'
import { formatDate, loadCatalogs, placeholders, setLocale } from 'haraka/i18n'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { describeOnboard } from '../../src/admin-ui/onboard.ts'
import { onboard } from '../../src/admin-ui/onboard.i18n.ts'
import type { OnboardText } from '../../src/admin-ui/onboard-text.ts'
import {
  type DkimKeyFile,
  type DoctorInputs,
  type DoctorReport,
  dkimPublicKey,
  domainRecords,
  planChanges,
  reverseName,
  runDoctor,
} from '../../src/onboard/index.ts'
import { english, say } from '../../src/onboard/text.ts'
import { client, onboardConfig, zoneOf } from './support.ts'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['admin-onboard']), [])
})
afterEach(() => setLocale('en'))

const NB = '\u00a0'
const inEnglish = (text: OnboardText) => describeOnboard(text, onboard.in('en').t)
const inFrench = (text: OnboardText) => describeOnboard(text, onboard.in('fr-CA').t)
const inPseudo = (text: OnboardText) => describeOnboard(text, onboard.in('en-XA').t)

const dkim: DkimKeyFile = {
  domain: 'example.test',
  selector: 'r1',
  algorithm: 'rsa-sha256',
  state: 'active',
  createdAt: 0,
  publicKey: dkimPublicKey(generateKeyPairSync('ed25519').privateKey),
}
const settings = client({ mta_sts: { mode: 'enforce' } })
const records = domainRecords({
  domain: 'example.test',
  me: 'mail.example.test',
  config: onboardConfig({ main: { ipv4: '192.0.2.1', ipv6: '2001:db8::1' } }),
  client: settings,
  dkim: [dkim],
})
const inputs: DoctorInputs = {
  domain: 'example.test',
  records,
  mxHosts: ['mail.example.test'],
  addresses: ['192.0.2.1'],
  mtaStsPolicy: mtaStsPolicy(settings.mtaSts) as string,
  davUrl: 'https://mail.example.test/dav/',
}

async function check(
  zone: Parameters<typeof zoneOf>[1],
  answer: Parameters<typeof runDoctor>[1]['fetchRedirect'] = async () => null,
) {
  const base = zoneOf(
    records.filter((r) => !['spf', 'dmarc', 'mta-sts', 'tls-rpt', 'autoconfig', 'mx'].includes(r.id)),
    zone,
  )
  return runDoctor(inputs, { dns: zoneResolver(base), fetchPolicy: async () => null, fetchRedirect: answer })
}

const textOf = (report: DoctorReport, id: string) => report.checks.find((c) => c.id === id)?.text

describe('the doctor sends message codes beside its English sentences', () => {
  test('a missing record: the code, the values, and the same English as `message`', async () => {
    const report = await runDoctor(inputs, { dns: zoneResolver({}), fetchPolicy: async () => null })
    assert.deepEqual(textOf(report, 'mx'), {
      code: 'check.missing.mx',
      params: { type: 'MX', name: 'example.test', value: '10 mail.example.test' },
    })
    assert.deepEqual(textOf(report, 'ptr:192.0.2.1'), {
      code: 'check.ptr.missing',
      params: { ip: '192.0.2.1', mx: 'mail.example.test' },
    })
    assert.deepEqual(textOf(report, 'mta-sts-policy'), {
      code: 'check.https-unreachable',
      params: { url: 'https://mta-sts.example.test/.well-known/mta-sts.txt' },
    })
  })

  test('a record with no sentence of its own carries its purpose as a nested message', async () => {
    const report = await runDoctor(inputs, { dns: zoneResolver({}), fetchPolicy: async () => null })
    const srv = report.checks.find((c) => c.id === 'srv:submissions')
    assert.equal(srv?.text?.code, 'check.missing.other')
    assert.deepEqual(srv?.text?.params.purpose, { code: 'purpose.srv.submissions', params: {} })
    setLocale('fr-CA')
    assert.match(inFrench(srv?.text as OnboardText), new RegExp(`Clients de courriel${NB}: soumission sur TLS`))
  })

  test('an ok check has no code', async () => {
    const report = await runDoctor(inputs, { dns: zoneResolver(zoneOf(records, {})), fetchPolicy: async () => null })
    const ok = report.checks.find((c) => c.status === 'ok')
    assert.equal(ok?.message, '')
    assert.equal(ok?.text, undefined)
  })

  test('every sentence of every scenario renders in English as its `message`, and in French and the pseudo-locale without a gap', async () => {
    const reports = [
      await runDoctor(inputs, { dns: zoneResolver({}), fetchPolicy: async () => null }),
      await check({
        [reverseName('192.0.2.1')]: { PTR: ['ec2-1-2-3-4.compute.amazonaws.com'] },
        'example.test': {
          MX: [{ priority: 10, exchange: 'mx.elsewhere.test' }],
          TXT: ['v=spf1 ip4:198.51.100.7 +all', 'v=spf1 a -all'],
        },
        '_dmarc.example.test': { TXT: ['v=DMARC1; p=none'] },
        'mail.example.test': { A: ['198.51.100.9'], AAAA: ['2001:db8::1'] },
        '_submissions._tcp.example.test': { SRV: [{ priority: 0, weight: 1, port: 25, name: 'mail.example.test' }] },
        '_caldavs._tcp.example.test': { TXT: ['path=/caldav/'] },
      }),
      await check(
        {
          [reverseName('192.0.2.1')]: { PTR: ['mail.example.test'] },
          'mail.example.test': { A: ['192.0.2.2'] },
          'example.test': { TXT: ['v=spf1 include:_spf.host.test -all'], CNAME: ['elsewhere.test'] },
          '_dmarc.example.test': { TXT: ['v=DMARC1; p=reject; rua=mailto:x@example.test'] },
          'r1._domainkey.example.test': { TXT: [`v=DKIM1; k=ed25519; p=${dkim.publicKey}`] },
        },
        async () => ({ status: 200, location: null }),
      ),
    ]
    const codes = new Set<string>()
    for (const c of reports.flatMap((r) => r.checks)) {
      if (c.status === 'ok') continue
      const text = c.text as OnboardText
      codes.add(text.code)
      assert.equal(inEnglish(text), c.message, c.id)
      const french = inFrench(text)
      assert.notEqual(french, c.message, c.id)
      assert.doesNotMatch(french, /[{}]/, c.id)
      assert.match(inPseudo(text), /^\[/, c.id)
    }
    for (const code of [
      'check.missing.mx',
      'check.missing.other',
      'check.ptr.other-name-aws',
      'check.wrong.spf-duplicate',
      'check.wrong.mx-elsewhere',
      'check.wrong.address',
      'check.wrong.generic',
      'check.wrong.path',
      'check.wrong.dkim-type',
      'check.wrong.apex-cname',
      'check.wrong.dmarc-dkim-reject',
      'check.warn.dmarc-none',
      'check.warn.spf-indirect',
      'check.well-known.not-redirect',
    ])
      assert.ok(codes.has(code), code)
  })
})

describe('sentence order and plurals in French', () => {
  test('minutes: one form below two, in both languages', () => {
    const wait = (count: number) => say('check.pending', { zone: 'example.test', count })
    assert.match(english(wait(1)), /up to 1 minute,/)
    assert.match(english(wait(5)), /up to 5 minutes,/)
    assert.match(inFrench(wait(1)), /jusqu’à 1 minute,/)
    assert.match(inFrench(wait(2)), /jusqu’à 2 minutes,/)
  })

  test('SPF conflict: one record or several, and "nothing new" as a nested message', () => {
    const wanted = records.find((r) => r.id === 'spf') as (typeof records)[number]
    const plan = (...values: string[]) =>
      planChanges([wanted], 'example.test', [{ name: 'example.test', type: 'TXT', ttl: 300, values }], new Set())[0]
    const one = plan('v=spf1 include:a.test -all')
    assert.equal(one?.text.code, 'plan.conflict.spf')
    assert.equal(one?.text.params.count, 1)
    assert.match(
      inFrench(one?.text as OnboardText),
      /^L’enregistrement SPF v=spf1 include:a\.test -all est déjà publié;/,
    )
    const two = plan('v=spf1 include:a.test -all', 'v=spf1 include:b.test -all')
    assert.equal(two?.text.params.count, 2)
    assert.match(inFrench(two?.text as OnboardText), /^Les enregistrements SPF .* sont déjà publiés;/)
    assert.match(english(two?.text as OnboardText), /^SPF records /)
    const nothing = plan('v=spf1 mx ip4:192.0.2.1 ip6:2001:db8::1 include:a.test -all', 'v=spf1 -all')
    assert.deepEqual(nothing?.text.params.added, { code: 'plan.nothing-new', params: {} })
    assert.match(inFrench(nothing?.text as OnboardText), /ajoute rien de nouveau\./)
  })

  test('a retired key keeps its ISO date for API clients and shows a date in the language on screen', () => {
    const retired = domainRecords({
      domain: 'example.test',
      me: 'mail.example.test',
      config: onboardConfig(),
      client: settings,
      dkim: [{ ...dkim, state: 'retired', keepUntil: Date.UTC(2027, 0, 5, 12) }],
      now: 0,
    }).find((r) => r.id === 'dkim:r1')
    assert.match(retired?.purpose as string, /keep it until 2027-01-05T12:00:00\.000Z$/)
    assert.deepEqual(retired?.purposeText.params, { until: { date: '2027-01-05T12:00:00.000Z' } })
    setLocale('fr-CA')
    assert.equal(
      describeOnboard(retired?.purposeText as OnboardText).split('jusqu’au ')[1],
      formatDate('fr-CA', '2027-01-05T12:00:00.000Z', { timeZone: 'UTC' }),
    )
    assert.match(describeOnboard(retired?.purposeText as OnboardText), /5 janv\. 2027/)
    setLocale('en')
    assert.match(describeOnboard(retired?.purposeText as OnboardText), /keep it until Jan 5, 2027$/)
  })
})

test('every message renders in French and the pseudo-locale from its own placeholders, and French has the same placeholders', () => {
  for (const [key, message] of Object.entries(onboard.en)) {
    const values = Object.fromEntries(placeholders(message).map((n) => [n, n === 'count' ? 2 : `‹${n}›`]))
    const item: OnboardText = { code: key, params: values }
    const french = inFrench(item)
    assert.doesNotMatch(french, /[{}]/, key)
    for (const n of placeholders(message)) if (n !== 'count') assert.ok(french.includes(`‹${n}›`), `${key}: {${n}}`)
    assert.match(inPseudo(item), /^\[.*\]$/, key)
  }
})
