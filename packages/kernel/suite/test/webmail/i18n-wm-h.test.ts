import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import { PRESETS } from 'haraka/core/rights'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import type { Mailbox, SetResponse } from '../../src/webmail/jmap/types.ts'
import { type Grant, grantDates, GrantsError, lastUsed, scopeWords } from '../../src/webmail/grants.ts'
import { appsText } from '../../src/webmail/grants.i18n.ts'
import {
  jmapRightsOf,
  levelOfJmap,
  levelOfLetters,
  notificationText,
  principalLabel,
  SEND_LABELS,
  SHARE_LEVELS,
  type ShareNotification,
  shareEntries,
} from '../../src/webmail/sharing.ts'
import { sharingText } from '../../src/webmail/sharing.i18n.ts'
import { SharingModel } from '../../src/webmail/state/sharing.ts'
import { ALICE, startSuite } from './support/suite-server.ts'
import { notificationsText } from '../../ui/webmail/notifications.i18n.ts'
import { settingsText } from '../../ui/webmail/settings.i18n.ts'

const NB = '\u00a0'
const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }

let stop: () => Promise<void>
before(async () => {
  stop = await startSuite()
})
after(() => stop?.())

const client = (who: { username: string; password: string }) =>
  new JmapClient({
    sessionUrl: `${process.env.WEBMAIL_SUITE_URL}/.well-known/jmap`,
    headers: () => ({ authorization: `Basic ${Buffer.from(`${who.username}:${who.password}`).toString('base64')}` }),
  })

before(async () => {
  assert.deepEqual(
    await loadCatalogs('fr-CA', ['webmail-sharing', 'webmail-apps', 'webmail-settings', 'webmail-notifications']),
    [],
  )
})
afterEach(() => setLocale('en'))

const note = (over: Partial<ShareNotification>): ShareNotification => ({
  id: 'n1',
  created: '2026-12-01T00:00:00Z',
  changedBy: { name: 'Alice', email: 'a@x' },
  objectType: 'Mailbox',
  objectAccountId: 'acc',
  objectId: 'o1',
  oldRights: null,
  newRights: jmapRightsOf('mailbox', PRESETS.mailbox.read),
  name: 'Projets',
  ...over,
})

describe('sharing in French', () => {
  it('names the levels and the sending rights in the language on screen, also for a list built before the switch', () => {
    const levels = SHARE_LEVELS.calendar
    assert.equal(levels[2]?.label, 'Can view and respond to invitations')
    setLocale('fr-CA')
    assert.deepEqual(
      levels.map((l) => l.label),
      [
        'Peut seulement consulter les disponibilités',
        'Peut consulter',
        'Peut consulter et répondre aux invitations',
        'Peut modifier',
        'Peut modifier et partager',
      ],
    )
    assert.equal(levelOfLetters('mailbox', undefined).label, 'Aucun accès')
    assert.equal(levelOfLetters('mailbox', 'lw').label, 'Accès personnalisé')
    assert.equal(levelOfJmap('mailbox', { mayReadItems: true, maySetKeywords: true }).label, 'Accès personnalisé')
    assert.equal(SEND_LABELS['on-behalf'], 'Peut envoyer de ma part')
    assert.equal(SEND_LABELS.none, 'Ne peut pas envoyer pour moi')
    assert.equal(principalLabel(undefined, 'anyone'), 'Tout le monde')
  })

  it('writes each share notice as one sentence per noun, with the object between guillemets and the right contraction', () => {
    setLocale('fr-CA')
    const q = (name: string) => `«${NB}${name}${NB}»`
    assert.equal(notificationText(note({})), `Alice a partagé le dossier ${q('Projets')} avec vous (Peut consulter)`)
    assert.equal(
      notificationText(
        note({ objectType: 'Calendar', name: 'Équipe', newRights: jmapRightsOf('calendar', PRESETS.calendar.read) }),
      ),
      `Alice a partagé le calendrier ${q('Équipe')} avec vous (Peut consulter)`,
    )
    assert.equal(
      notificationText(
        note({
          objectType: 'AddressBook',
          oldRights: jmapRightsOf('addressbook', PRESETS.addressbook.read),
          newRights: jmapRightsOf('addressbook', PRESETS.addressbook.write),
        }),
      ),
      `Alice a modifié votre accès au carnet d’adresses ${q('Projets')} (Peut modifier)`,
    )
    assert.equal(
      notificationText(
        note({ objectType: 'FileNode', oldRights: jmapRightsOf('files', PRESETS.files.read), newRights: null }),
      ),
      `Alice a cessé de partager le dossier ${q('Projets')} avec vous`,
    )
    assert.equal(
      notificationText(note({ changedBy: { name: '', email: null } })),
      `Une personne a partagé le dossier ${q('Projets')} avec vous (Peut consulter)`,
    )
  })

  it('sorts the people of a share with the collation of the language on screen', () => {
    // fr-CA reads accents from the end of the word: cote, côte, coté, côté
    const principals = new Map(
      ['côté', 'coté', 'cote', 'côte'].map((name, i) => [
        `p${i}`,
        { id: `p${i}`, type: 'individual' as const, name, email: null },
      ]),
    )
    const shareWith = Object.fromEntries([...principals.keys()].map((id) => [id, jmapRightsOf('mailbox', 'lr')]))
    const order = () => shareEntries('mailbox', shareWith, principals).map((e) => e.label)
    assert.deepEqual(order(), ['cote', 'coté', 'côte', 'côté'])
    setLocale('fr-CA')
    assert.deepEqual(order(), ['cote', 'côte', 'coté', 'côté'])
  })
})

describe('the sidebar of shared accounts in French', () => {
  it('orders the folders alice shares with the collation of the language on screen', async () => {
    const alice = new SharingModel(client(ALICE))
    const names = ['côté', 'coté', 'cote', 'côte']
    const created = await alice.client.call<SetResponse<Mailbox>>('Mailbox/set', {
      create: Object.fromEntries(names.map((name, i) => [`m${i}`, { name }])),
    })
    const [bob] = await alice.findPrincipals('bob')
    for (let i = 0; i < names.length; i++)
      await alice.share(
        'mailbox',
        alice.client.ownAccountId,
        created.created?.[`m${i}`]?.id as string,
        bob?.id as string,
        jmapRightsOf('mailbox', SHARE_LEVELS.mailbox[0]?.rights as string),
      )
    const folders = async () => {
      const model = new SharingModel(client(BOB))
      await model.load()
      return model.state.accounts.find((a) => a.name === ALICE.username)?.mailboxes.map((m) => m.name)
    }
    assert.deepEqual(await folders(), ['cote', 'coté', 'côte', 'côté'])
    setLocale('fr-CA')
    assert.deepEqual(await folders(), ['cote', 'côte', 'coté', 'côté'])
  })
})

describe('connected apps in French', () => {
  const grant: Grant = {
    id: 'g1',
    client: 'Assistant',
    scopes: ['mail:read'],
    createdAt: '2026-12-03T15:00:00Z',
    lastUsedAt: '2026-12-23T09:00:00Z',
  }
  const now = Date.parse('2026-12-24T12:00:00Z')

  it('writes the scopes and the relative time in French, and leaves an unknown scope as it is', () => {
    setLocale('fr-CA')
    assert.deepEqual(scopeWords(['mail:send', 'files:write', 'x:other', 'mail:send']), [
      'Envoyer des courriels',
      'Modifier les fichiers',
      'x:other',
    ])
    assert.equal(lastUsed('2026-12-24T09:00:00Z', now), 'aujourd’hui')
    assert.equal(lastUsed('2026-12-23T09:00:00Z', now), 'hier')
    assert.equal(lastUsed('2026-12-14T12:00:00Z', now), 'il y a 10 jours')
    assert.equal(lastUsed('2026-09-24T12:00:00Z', now), 'il y a 3 mois')
    assert.equal(lastUsed('2024-12-01T12:00:00Z', now), 'il y a 2 ans')
    assert.equal(lastUsed('never', now), 'inconnue')
  })

  it('puts the date and the last use in the order of the sentence of each language', () => {
    assert.match(
      grantDates(grant, now),
      /^Connected \d{1,2} December 2026 · last used yesterday$|^Connected December \d{1,2}, 2026 · last used yesterday$/,
    )
    setLocale('fr-CA')
    assert.equal(grantDates(grant, now), `Connexion${NB}: 3 décembre 2026 · dernière utilisation${NB}: hier`)
    assert.equal(
      grantDates({ ...grant, lastUsedAt: 'never' }, now),
      `Connexion${NB}: 3 décembre 2026 · dernière utilisation${NB}: inconnue`,
    )
  })

  it('chooses the form of the history limit for 1 and for more days', () => {
    const limit = (days: number, lang: 'en' | 'fr-CA') => appsText.in(lang).t('grant.limit', { count: days })
    assert.equal(limit(1, 'en'), 'Limited to the last 1 day of mail.')
    assert.equal(limit(2, 'en'), 'Limited to the last 2 days of mail.')
    assert.equal(limit(1, 'fr-CA'), 'Accès limité aux courriels du dernier jour.')
    assert.equal(limit(2, 'fr-CA'), 'Accès limité aux courriels des 2 derniers jours.')
    assert.equal(limit(90, 'fr-CA'), 'Accès limité aux courriels des 90 derniers jours.')
  })

  it('words a server status in the language on screen', () => {
    setLocale('fr-CA')
    assert.equal(appsText.t('error.status', { status: '503' }), 'Le serveur a répondu 503')
    assert.equal(new GrantsError(appsText.t('error.status', { status: '503' }), 503).status, 503)
  })
})

describe('settings in French', () => {
  it('names every tab and keeps the protocol name', () => {
    const fr = settingsText.in('fr-CA')
    assert.equal(fr.t('tab.sessions'), 'Se déconnecter partout')
    assert.equal(fr.t('tab.smime'), 'S/MIME')
    assert.equal(fr.t('identity.label', { address: 'a@x.test' }), 'Identité a@x.test')
    assert.equal(fr.t('images.removeLabel', { address: 'a@x.test' }), 'Retirer a@x.test')
  })

  it('words the status of the notification setting and the iPhone advice', () => {
    const fr = notificationsText.in('fr-CA')
    assert.equal(fr.t('status.on'), 'Les notifications sont activées')
    assert.match(fr.t('unsupported.homeScreen'), /^Sur iPhone et iPad, ajoutez cette page à votre écran d’accueil/)
  })

  it('says who and which object in the sentence of the delegation dialog', () => {
    const fr = sharingText.in('fr-CA')
    assert.equal(fr.t('delegate.saved', { name: 'Bob' }), 'Accès enregistré pour Bob')
    assert.equal(fr.t('delegate.removed', { name: 'Bob' }), 'Accès retiré pour Bob')
    assert.equal(
      fr.t('share.title.addressbook', { name: 'Équipe' }),
      `Partager le carnet d’adresses «${NB}Équipe${NB}»`,
    )
    assert.equal(fr.t('share.group', { name: 'Équipe' }), `Groupe${NB}: Équipe`)
  })
})
