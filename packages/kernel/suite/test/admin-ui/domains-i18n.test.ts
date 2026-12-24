import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { loadCatalogs, namespaces, setLocale } from 'haraka/i18n'
import { answerText, skipReasonText } from '../../src/admin-ui/blocklists.ts'
import { adminBlocklists } from '../../src/admin-ui/blocklists.i18n.ts'
import { type DomainStatus, dnsSummary } from '../../src/admin-ui/dns-status.ts'
import { adminDns } from '../../src/admin-ui/dns.i18n.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { type BlocklistRow, type DoctorReport, onboardText, recordLabel } from '../../src/admin-ui/onboard.ts'
import { cacheNote } from '../../src/admin-ui/publish-wait.ts'
import { adminPublish } from '../../src/admin-ui/publish.i18n.ts'
import { OnboardingWizard } from '../../src/admin-ui/wizard.ts'
import '../../ui/admin-ui/catalogs.ts'

before(async () => {
  assert.deepEqual(
    await loadCatalogs(
      'fr-CA',
      namespaces().map((n) => n.name),
    ),
    [],
  )
})
afterEach(() => setLocale('en'))

const NB = '\u00a0'
const fr = () => setLocale('fr-CA')

const check = (id: string, status: string, required: boolean) =>
  ({ id, status, required, found: [], message: '' }) as DomainStatus['checks'][number]
const domain = (name: string, ...checks: DomainStatus['checks'][number][]): DomainStatus => ({
  domain: name,
  tenant: null,
  checkedAt: '',
  ok: checks.length === 0,
  checks,
})

describe('record labels and the dashboard DNS figure', () => {
  it('names a record in the language on screen; protocol names and arguments stay as they are', () => {
    assert.equal(recordLabel('ptr:192.0.2.1'), 'Reverse DNS (PTR) (192.0.2.1)')
    assert.equal(recordLabel('port25'), 'Outbound port 25')
    assert.equal(recordLabel('mx'), 'MX')
    fr()
    assert.equal(recordLabel('ptr:192.0.2.1'), 'DNS inverse (PTR) (192.0.2.1)')
    assert.equal(recordLabel('port25'), 'Port 25 sortant')
    assert.equal(recordLabel('dkim:s1'), 'DKIM (s1)')
    assert.equal(recordLabel('custom'), 'custom')
  })

  it('counts with the singular for 0 and 1 and the plural from 2', () => {
    fr()
    const none = dnsSummary([domain('a.test')])
    assert.deepEqual(none, { dot: 'dot-ok', value: 'Tout est OK', meta: '1 OK · 0 en échec · 0 avec conseil' })
    const two = dnsSummary([
      domain('a.test', check('dmarc', 'warn', true)),
      domain('b.test', check('spf', 'warn', true)),
      domain('c.test', check('mx', 'missing', true)),
    ])
    assert.deepEqual(two, { dot: 'dot-error', value: '1 à corriger', meta: '0 OK · 1 en échec · 2 avec conseils' })
    assert.equal(dnsSummary(null).meta, 'Pas encore vérifié')
  })
})

describe('the publish wait', () => {
  const report = (negativeTtl?: number) => ({ negativeTtl }) as DoctorReport

  it('says how long the caches may hold the old answer, in minutes, 0 and 1 singular', () => {
    fr()
    assert.equal(cacheNote(report(0)).endsWith('jusqu’à 0 minute.'), true)
    assert.equal(cacheNote(report(60)).endsWith('jusqu’à 1 minute.'), true)
    assert.equal(cacheNote(report(61)).endsWith('jusqu’à 2 minutes.'), true)
    assert.match(cacheNote(report()), /^Les caches DNS peuvent conserver l’ancienne réponse jusqu’à l’expiration/)
  })
})

describe('the onboarding wizard in French', () => {
  const wizard = () => new OnboardingWizard({} as never, {} as never)

  it('words each refusal in the language on screen, and quotes the name the person typed', async () => {
    fr()
    const w = wizard()
    assert.equal(await w.create({ name: 'not a domain' }), false)
    assert.equal(w.state.error, `«${NB}not a domain${NB}» n’est pas un nom de domaine valide.`)
    assert.equal(await w.create({ name: '  ' }), false)
    assert.equal(w.state.error, 'Un nom vide n’est pas un nom de domaine valide.')
    assert.equal(await w.showRecords(), false)
    assert.match(w.state.error ?? '', /^Générez d’abord une clé DKIM/)
    assert.equal(w.finish(), false)
    assert.match(w.state.error ?? '', /^Certains enregistrements obligatoires/)
  })

  it('keeps the English wording on an English screen', async () => {
    const w = wizard()
    await w.create({ name: '' })
    assert.equal(w.state.error, 'An empty name is not a valid domain name.')
    await w.create({ name: 'a b' })
    assert.equal(w.state.error, 'a b is not a valid domain name.')
  })
})

describe('plural messages of the domain screens', () => {
  const counts = [0, 1, 2]

  it('banner and status counts: 0 and 1 singular in French, 2 plural', () => {
    const t = adminDns.in('fr-CA').t
    assert.deepEqual(
      counts.map((count) => t('banner.problems', { count }).split(NB)[0]),
      ['Problèmes DNS sur 0 domaine', 'Problèmes DNS sur 1 domaine', 'Problèmes DNS sur 2 domaines'],
    )
    assert.deepEqual(
      counts.map((count) => t('banner.advice', { count })),
      ['Conseils DNS pour 0 domaine.', 'Conseils DNS pour 1 domaine.', 'Conseils DNS pour 2 domaines.'],
    )
    assert.deepEqual(
      counts.map((count) => t('count.missing', { count })),
      ['0 manquant', '1 manquant', '2 manquants'],
    )
    assert.deepEqual(
      counts.map((count) => t('records.optional', { count })),
      ['0 facultatif', '1 facultatif', '2 facultatifs'],
    )
    assert.equal(adminDns.in('en').t('count.warn', { count: 2 }), '2 warnings')
  })

  it('blocklist counts', () => {
    const t = adminBlocklists.in('fr-CA').t
    assert.match(t('banner.head', { count: 1 }), /^Une adresse d’envoi de ce serveur figure sur/)
    assert.match(t('banner.head', { count: 3 }), /^3 adresses d’envoi de ce serveur figurent sur/)
    assert.deepEqual(
      counts.map((count) => t('clean.count', { count })),
      ['absente de 0 liste', 'absente de 1 liste', 'absente de 2 listes'],
    )
    assert.match(t('card.more', { count: 1 }), /^1 autre adresse configurée n’est pas vérifiée/)
    assert.match(t('card.more', { count: 5 }), /^5 autres adresses configurées ne sont pas vérifiées/)
    assert.equal(
      adminBlocklists.in('en').t('card.more', { count: 1 }),
      '1 more configured address is not checked: at most 32 are.',
    )
  })

  it('publish counts', () => {
    const t = adminPublish.in('fr-CA').t
    assert.deepEqual(
      counts.map((count) => t('apply.count', { count })),
      ['Appliquer 0 modification', 'Appliquer 1 modification', 'Appliquer 2 modifications'],
    )
    assert.equal(t('published', { count: 2, provider: 'Cloudflare' }), '2 modifications publiées chez Cloudflare')
  })
})

describe('sentences with an element inside', () => {
  it('keeps the slots where the French sentence puts them', () => {
    const t = adminDns.in('fr-CA')
    assert.deepEqual(t.parts('banner.more', { count: 3 }), [`3 de plus${NB}: `, { slot: 'link' }])
    assert.deepEqual(t.parts('host.known', {}), [
      'Votre DNS est hébergé chez ',
      { slot: 'provider' },
      ' (zone ',
      { slot: 'zone' },
      ').',
    ])
    assert.deepEqual(adminDns.in('en').parts('banner.item', { record: 'SPF' }), [{ slot: 'domain' }, ': SPF'])
    assert.deepEqual(t.parts('banner.item', { record: 'SPF' }), [{ slot: 'domain' }, `${NB}: SPF`])
    assert.deepEqual(adminBlocklists.in('fr-CA').parts('clean.line', {}), [
      { slot: 'address' },
      `${NB}: `,
      { slot: 'status' },
    ])
  })
})

describe('times and reasons', () => {
  it('writes the time of a check in the language on screen', () => {
    const time = formatTime('2026-11-29T14:05:00Z')
    assert.equal(adminDns.t('doctor.checked', { time }), 'checked 2026-11-29 14:05 UTC')
    fr()
    assert.match(
      adminDns.t('doctor.checked', { time: formatTime('2026-11-29T14:05:00Z') }),
      /^vérifié le 2026-11-29 14 h 05 UTC$/,
    )
  })

  it('words why an address is not checked, and shows a reason it does not know as it is', () => {
    assert.equal(skipReasonText('not public'), 'not a public address')
    fr()
    assert.equal(skipReasonText('not public'), 'n’est pas une adresse publique')
    assert.equal(skipReasonText('range'), `une plage${NB}: seules les adresses individuelles sont vérifiées`)
    assert.equal(skipReasonText('toString'), 'toString')
    assert.equal(skipReasonText('loopback'), 'loopback')
  })
})

describe('texts the onboard API sends as codes', () => {
  const listed = {
    answers: ['127.0.0.2', '127.0.0.4'],
    meanings: ['SBL: a spam source or spam operation', null],
    meaningTexts: [{ code: 'dnsbl.meaning.spamhaus-sbl', params: {} }, null],
  } as unknown as BlocklistRow

  it('renders the code in the language on screen, and the English of a server that sends none', () => {
    assert.equal(answerText(listed), '127.0.0.2 (SBL: a spam source or spam operation), 127.0.0.4')
    assert.equal(
      answerText({ ...listed, meaningTexts: undefined }),
      '127.0.0.2 (SBL: a spam source or spam operation), 127.0.0.4',
    )
    fr()
    assert.equal(
      answerText(listed),
      `127.0.0.2 (SBL${NB}: une source de pourriels ou une activité de pollupostage), 127.0.0.4`,
    )
    assert.equal(
      answerText({ ...listed, meaningTexts: undefined }),
      '127.0.0.2 (SBL: a spam source or spam operation), 127.0.0.4',
    )
    assert.equal(onboardText(undefined, 'No MX record'), 'No MX record')
    assert.equal(onboardText(null, 'x'), 'x')
  })
})
