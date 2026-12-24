import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { PRESETS } from 'haraka/core/rights'
import { loadCatalogs, namespaces, setLocale } from 'haraka/i18n'
import { ApiError } from '../../src/admin-ui/api.ts'
import {
  granteeLabel,
  KINDS,
  kindLabel,
  LEVELS,
  levelOf,
  seenLabel,
  sendLabel,
  shareProblem,
} from '../../src/admin-ui/sharing.ts'
import { adminSharing } from '../../src/admin-ui/sharing.i18n.ts'
import { adminAccounts } from '../../ui/admin-ui/accounts.i18n.ts'
import { adminConnected } from '../../ui/admin-ui/connected.i18n.ts'
import { adminDirectory } from '../../ui/admin-ui/directory.i18n.ts'
import { adminMe } from '../../ui/admin-ui/me.i18n.ts'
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

describe('plural messages', () => {
  const counts = [0, 1, 2, 21]

  it('count the members of a group: French one covers 0 and 1, English says 1 member', () => {
    assert.deepEqual(
      counts.map((count) => adminAccounts.in('en').t('members', { count })),
      ['0 members', '1 member', '2 members', '21 members'],
    )
    assert.deepEqual(
      counts.map((count) => adminAccounts.in('fr-CA').t('members', { count })),
      ['0 membre', '1 membre', '2 membres', '21 membres'],
    )
  })

  it('count app passwords beside the revoke choice', () => {
    assert.deepEqual(
      counts.map((count) => adminAccounts.in('en').t('revoke.count', { count })),
      ['0 app passwords', '1 app password', '2 app passwords', '21 app passwords'],
    )
    assert.deepEqual(
      counts.map((count) => adminAccounts.in('fr-CA').t('revoke.count', { count })),
      [
        '0 mot de passe d’application',
        '1 mot de passe d’application',
        '2 mots de passe d’application',
        '21 mots de passe d’application',
      ],
    )
  })

  it('count the days a connected app may read back, with the number grouped in French', () => {
    assert.equal(adminConnected.in('en').t('history', { count: 1 }), 'limited to the last 1 day')
    assert.equal(adminConnected.in('en').t('history', { count: 30 }), 'limited to the last 30 days')
    assert.equal(adminConnected.in('fr-CA').t('history', { count: 1 }), 'limité au dernier jour de courriels')
    assert.equal(adminConnected.in('fr-CA').t('history', { count: 30 }), 'limité aux 30 derniers jours de courriels')
    assert.equal(
      adminConnected.in('fr-CA').t('history', { count: 1000 }),
      `limité aux 1${NB}000 derniers jours de courriels`,
    )
  })
})

describe('sentences with the name in another place', () => {
  it('writes the delegation line, the held count and the confirmations with the name in the right place', () => {
    const name = 'ana@example.test'
    assert.equal(
      adminSharing.in('en').t('intro.delegation', { name }),
      "People who may use ana@example.test's mail, calendars and contacts, and send for it.",
    )
    assert.equal(
      adminSharing.in('fr-CA').t('intro.delegation', { name }),
      `Personnes autorisées à utiliser le courriel, les calendriers et les contacts du compte «${NB}ana@example.test${NB}», et à envoyer en son nom.`,
    )
    assert.equal(adminDirectory.in('en').t('group.held', { count: 3 }), '3 held for moderation')
    assert.equal(adminDirectory.in('fr-CA').t('groups.held', { count: 3 }), `Retenus${NB}: 3`)
    assert.equal(
      adminMe.in('fr-CA').t('passkeys.remove.confirm', { name: 'Portable' }),
      `Retirer la clé d’accès «${NB}Portable${NB}»?`,
    )
  })

  it('leaves the status badge of the two-step card a slot, in the same place in both languages', () => {
    assert.deepEqual(adminMe.in('en').parts('twostep.status'), ['Status: ', { slot: 'state' }])
    assert.deepEqual(adminMe.in('fr-CA').parts('twostep.status'), [`État${NB}: `, { slot: 'state' }])
    assert.deepEqual(adminAccounts.in('fr-CA').parts('apps.created'), [
      'Nouveau mot de passe d’application ',
      { slot: 'name' },
      `. Copiez-le maintenant${NB}: il ne sera plus affiché.`,
    ])
  })
})

describe('the labels of the sharing helpers follow the language on screen', () => {
  it('name kinds, levels, send rights and the read state in French once the language changes', () => {
    assert.deepEqual(KINDS.map(kindLabel), ['Mail', 'Calendars', 'Contacts'])
    assert.equal(levelOf('mailbox', PRESETS.mailbox.read).label, 'Can read')
    assert.equal(sendLabel('on-behalf'), 'Send on behalf of this account')
    setLocale('fr-CA')
    assert.deepEqual(KINDS.map(kindLabel), ['Courriel', 'Calendriers', 'Contacts'])
    assert.equal(levelOf('mailbox', PRESETS.mailbox.read).label, 'Peut lire')
    assert.equal(levelOf('calendar', '0').label, 'Peut voir seulement libre/occupé')
    assert.equal(levelOf('mailbox', 'lrw').label, 'Personnalisé (lrw)')
    assert.equal(sendLabel('none'), 'Ne peut pas envoyer')
    assert.equal(sendLabel('on-behalf'), 'Envoyer au nom de ce compte')
    assert.equal(seenLabel('per-user'), 'Chaque personne garde son propre état lu/non lu')
  })

  it('reads a level of the shared tables in the language of the moment, not of the first read', () => {
    const level = LEVELS.calendar.find((l) => l.id === 'write')
    assert.equal(level?.label, 'Can edit and respond to invitations')
    setLocale('fr-CA')
    assert.equal(level?.label, 'Peut modifier et répondre aux invitations')
  })

  it('gives every level of every kind a French label that differs from the English one', () => {
    const english = KINDS.flatMap((k) => LEVELS[k].map((l) => l.label))
    setLocale('fr-CA')
    const french = KINDS.flatMap((k) => LEVELS[k].map((l) => l.label))
    assert.equal(english.length, french.length)
    english.forEach((label, i) => {
      if (label !== 'Contacts') assert.notEqual(french[i], label)
    })
  })

  it('names grantees and refusals in French', () => {
    setLocale('fr-CA')
    assert.equal(granteeLabel({ grantee: 'anyone', name: 'anyone' }), 'Tout le monde dans le locataire')
    assert.equal(granteeLabel({ grantee: 'g1', name: '$team@x.test' }), 'Groupe team@x.test')
    assert.equal(granteeLabel({ grantee: 'p9', name: null }), 'Compte supprimé (p9)')
    assert.equal(granteeLabel({ grantee: 'p2', name: 'b@x.test' }), 'b@x.test')
    assert.equal(
      shareProblem(new ApiError(404, 'not-found', 'not a share target'), 'x@y.test'),
      `x@y.test ne peut pas recevoir d’accès${NB}: seuls les groupes et les personnes du locataire de ce compte le peuvent.`,
    )
  })
})
