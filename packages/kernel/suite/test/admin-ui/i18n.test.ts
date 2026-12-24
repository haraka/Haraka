import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { loadCatalogs, namespaces, setLocale } from 'haraka/i18n'
import { ApiError } from '../../src/admin-ui/api.ts'
import { describeError, formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { adminErrors } from '../../src/admin-ui/errors.i18n.ts'
import { allowed, accessOf, attention, heldPostsLabel, pendingBadge, sections } from '../../src/admin-ui/nav.ts'
import { OPERATOR_REQUIRED } from '../../src/admin-ui/server-api.ts'
import { formatBytes, parseDuration, parseSize, passwordProblem, quotaFrom } from '../../src/admin-ui/validate.ts'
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

describe('describeError', () => {
  const TYPES = Object.keys(adminErrors.en)
    .filter((k) => k.startsWith('error.') && !['error.unmapped', 'error.status', 'error.withDetail'].includes(k))
    .map((k) => k.slice('error.'.length))

  it('has a sentence for every problem type the admin API and the onboard routes answer, in both languages', () => {
    assert.equal(TYPES.length, 37)
    for (const type of TYPES) {
      const english = describeError(new ApiError(400, type))
      assert.doesNotMatch(english, /^The server answered/, type)
      fr()
      const french = describeError(new ApiError(400, type))
      setLocale('en')
      assert.notEqual(french, english, type)
    }
  })

  it('puts the server’s English detail after the French sentence only where the sentence leaves something out', () => {
    fr()
    assert.equal(
      describeError(new ApiError(409, 'conflict', 'domain exists')),
      'Cet élément existe déjà. (domain exists)',
    )
    assert.equal(
      describeError(new ApiError(409, 'totp-enrolled', 'disable TOTP first')),
      'La connexion en deux étapes est déjà activée. Désactivez-la d’abord.',
    )
    assert.equal(describeError(new ApiError(403, 'csrf', 'missing token')).includes('missing'), false)
    assert.equal(describeError(new ApiError(401, OPERATOR_REQUIRED, 'x')).includes('(x)'), false)
  })

  it('shows an unmapped type as the server says it, with the status', () => {
    assert.equal(describeError(new ApiError(418, 'teapot', 'short and stout')), 'short and stout (418)')
    assert.equal(describeError(new ApiError(500, 'http-500')), 'The server answered 500.')
    fr()
    assert.equal(
      describeError(new ApiError(418, 'teapot', 'short and stout')),
      `Réponse du serveur${NB}: 418 (short and stout)`,
    )
    assert.equal(describeError(new ApiError(500, 'http-500')), 'Le serveur a répondu 500.')
  })
})

describe('times', () => {
  const at = Date.UTC(2026, 10, 29, 4, 5)

  it('writes the UTC time with the clock of the language', () => {
    assert.equal(formatTime(at), '2026-11-29 04:05 UTC')
    assert.equal(formatTime(Date.UTC(2026, 10, 29, 16, 45)), '2026-11-29 16:45 UTC')
    fr()
    assert.equal(formatTime(at), '2026-11-29 04 h 05 UTC')
    assert.equal(formatTime(Date.UTC(2026, 10, 29, 16, 45)), '2026-11-29 16 h 45 UTC')
    assert.equal(formatTime(null), '—')
    assert.equal(formatTime('not a date'), 'not a date')
  })

  it('says how long ago or how far ahead in the words of the language', () => {
    const now = 1_000_000_000_000
    fr()
    assert.equal(relativeTime(now + 10_000, now), 'à l’instant')
    assert.equal(relativeTime(now + 4 * 60_000, now), 'dans 4 min')
    assert.equal(relativeTime(now - 3 * 3_600_000, now), 'il y a 3 h')
    assert.equal(relativeTime(now - 2 * 86_400_000, now), 'il y a 2 j')
    assert.equal(relativeTime(now + 2 * 86_400_000, now), 'dans 2 j')
  })
})

describe('sizes and durations', () => {
  it('writes sizes with the units and the decimal mark of the language', () => {
    fr()
    assert.equal(formatBytes(null), 'illimité')
    assert.equal(formatBytes(512), `512${NB}o`)
    assert.equal(formatBytes(1536), `1,5${NB}Ko`)
    assert.equal(formatBytes(2 * 1024 ** 3), `2${NB}Go`)
    assert.equal(formatBytes(5 * 1024 ** 5), `5120${NB}To`)
  })

  it('reads what a person types in either spelling, with a decimal comma in French', () => {
    fr()
    assert.equal(parseSize('1,5 Go'), 1.5 * 1024 ** 3)
    assert.equal(parseSize('1,5 GB'), 1.5 * 1024 ** 3)
    assert.equal(parseSize('500 Mo'), 500 * 1024 ** 2)
    assert.equal(parseSize('2 Gio'), 2 * 1024 ** 3)
    assert.equal(parseSize(''), null)
    assert.ok(Number.isNaN(parseSize('-5')))
    assert.ok(Number.isNaN(parseSize('beaucoup')))
    setLocale('en')
    assert.equal(parseSize('1.5 GB'), 1.5 * 1024 ** 3)
    assert.equal(parseSize('1.5 Go'), 1.5 * 1024 ** 3)
    assert.ok(Number.isNaN(parseSize('-5')))
  })

  it('reads the French letters of a duration', () => {
    assert.equal(parseDuration('2j'), 172_800)
    assert.equal(parseDuration('1 sem'), 604_800)
    assert.equal(parseDuration('15 min'), 900)
    assert.equal(parseDuration('15m'), 900)
    assert.equal(parseDuration('7 d'), 604_800)
    assert.equal(parseDuration('7 jours'), null)
  })
})

describe('form messages', () => {
  it('counts the characters a password needs in the singular and the plural', () => {
    assert.equal(passwordProblem('', '', 1), 'The password needs at least 1 character.')
    assert.equal(passwordProblem('short', 'short'), 'The password needs at least 8 characters.')
    fr()
    assert.equal(passwordProblem('', '', 0), null)
    assert.equal(passwordProblem('', '', 1), 'Le mot de passe doit compter au moins 1 caractère.')
    assert.equal(passwordProblem('court', 'court'), 'Le mot de passe doit compter au moins 8 caractères.')
    assert.equal(passwordProblem('long enough', 'other'), 'Les deux mots de passe ne correspondent pas.')
  })

  it('names the quota field that is wrong, with French units in the example', () => {
    fr()
    assert.equal(
      quotaFrom({ storage: 'beaucoup' }),
      `Quota de stockage${NB}: indiquez une taille comme 2${NB}Go ou 500${NB}Mo, ou laissez le champ vide pour un quota illimité.`,
    )
    assert.match(quotaFrom({ mailboxes: '1,5' }) as string, /nombres entiers/)
  })
})

describe('navigation', () => {
  it('labels the sections in the language on screen', () => {
    const operator = accessOf({ roles: ['operator'], tenant: null })
    fr()
    assert.deepEqual(
      sections(operator).map((s) => s.label),
      [
        'Tableau de bord',
        'Domaines',
        'Comptes',
        'Groupes et listes',
        'Alias',
        'Locataires',
        'File d’attente',
        'File d’envoi en masse',
        'IP de sortie',
        'Régulation',
        'Bannissements',
        'Certificats',
        'Conservation',
        'Exclusions',
        'Mon compte',
      ],
    )
    assert.equal(allowed('queue', operator), true)
  })

  it('counts held posts, with 0 and 1 in the singular in French', () => {
    fr()
    assert.equal(heldPostsLabel(0), '0 message retenu à traiter')
    assert.equal(heldPostsLabel(1), '1 message retenu à traiter')
    assert.equal(heldPostsLabel(2), '2 messages retenus à traiter')
    assert.equal(heldPostsLabel(1234), `1${NB}234 messages retenus à traiter`)
  })

  it('writes the badge and the dashboard rows as whole sentences', () => {
    const todo = {
      lists: 0,
      heldLists: [{ list: 'a', address: 'announce@example.com', held: 3 }],
      dns: 1,
      certificates: 2,
      blocklists: 2,
      password: 1,
      video: 0,
      videoPages: [{ slug: 's', owner: 'o@example.com' }],
      storage: 1,
      total: 8,
    }
    fr()
    assert.equal(
      pendingBadge('domains', todo)?.label,
      '1 domaine avec des problèmes DNS, 2 inscriptions d’adresses d’envoi sur des listes de blocage DNS',
    )
    assert.equal(pendingBadge('certificates', todo)?.label, '2 commandes de certificat échouées')
    assert.deepEqual(
      attention(todo).map((r) => r.label),
      [
        `announce@example.com${NB}: 3 en attente de modération`,
        '1 domaine avec des problèmes DNS',
        '2 inscriptions d’adresses d’envoi sur des listes de blocage DNS',
        '2 commandes de certificat échouées',
        'Changez le mot de passe d’administration généré',
        'Le nettoyage du stockage échoue',
        '1 page de réservation demande des appels vidéo, mais aucun fournisseur vidéo n’est chargé',
      ],
    )
  })
})
