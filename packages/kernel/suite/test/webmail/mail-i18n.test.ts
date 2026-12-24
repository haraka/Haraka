import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import { parseSearch } from '../../src/webmail/search.ts'
import { folderName } from '../../src/webmail/state/folder-name.ts'
import { errorText, MailModel } from '../../src/webmail/state/mail.ts'
import { mailModel } from '../../src/webmail/state/mail-model.i18n.ts'
import { type Fixture, fixture } from './support/fixture.ts'

const NB = '\u00a0'

afterEach(() => setLocale('en'))

describe('the mail model in fr-CA', () => {
  let f: Fixture
  let m: MailModel
  beforeEach(async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    f = await fixture(40)
    m = new MailModel(f.client, { now: () => new Date('2026-11-29T12:00:00Z') })
    await m.start()
  })
  afterEach(() => f.close())

  const inbox = () => m.mailbox('inbox')?.id as string

  test('a count of conversations takes the singular for 0 and 1, the plural from 2', () => {
    setLocale('fr-CA')
    const said = [0, 1, 2].map((count) => mailModel.t('toast.archived', { count }))
    assert.deepEqual(said, ['0 conversation archivée', '1 conversation archivée', '2 conversations archivées'])
    setLocale('en')
    assert.deepEqual(
      [0, 1, 2].map((count) => mailModel.t('toast.archived', { count })),
      ['Archived 0 conversations', 'Archived 1 conversation', 'Archived 2 conversations'],
    )
  })

  test('archive and delete say how many conversations, in whole sentences', async () => {
    setLocale('fr-CA')
    await m.archive([m.state.list.ids[0] as string])
    assert.equal(m.state.toast?.message, '1 conversation archivée')
    await m.remove([m.state.list.ids[0] as string, m.state.list.ids[1] as string])
    assert.equal(m.state.toast?.message, '2 conversations mises à la corbeille')
  })

  test('a move names the folder the way the folder shows: by role, or by the name the user gave it', async () => {
    setLocale('fr-CA')
    const rep = m.state.list.ids[0] as string
    await m.move([rep], m.mailbox('trash')?.id as string)
    assert.equal(m.state.toast?.message, `1 conversation déplacée vers le dossier «${NB}Corbeille${NB}»`)
    const made = await m.createMailbox('Factures')
    await m.move([m.state.list.ids[0] as string], made as string)
    assert.equal(m.state.toast?.message, `1 conversation déplacée vers le dossier «${NB}Factures${NB}»`)
  })

  test('mark all read names the folder, and the unread count agrees with the plural', async () => {
    setLocale('fr-CA')
    await m.markAllRead(inbox())
    assert.match(
      m.state.toast?.message ?? '',
      new RegExp(`^\\d+ messages? du dossier «${NB}Boîte de réception${NB}» marqués? comme lus?$`),
    )
    await m.markAllRead(inbox())
    assert.equal(m.state.toast?.message, `Aucun message non lu dans le dossier «${NB}Boîte de réception${NB}»`)
  })

  test('a refused update keeps both halves of the sentence, with the semicolon right after the first', () => {
    setLocale('fr-CA')
    assert.equal(
      mailModel.t('toast.refused', {
        done: mailModel.t('toast.read', { count: 3 }),
        failed: mailModel.t('toast.notUpdated', { count: 1 }),
      }),
      '3 conversations marquées comme lues; 1 non mis à jour',
    )
  })

  test('an unlabelled folder in a toast reads as a folder, with no name spliced in', () => {
    setLocale('fr-CA')
    assert.equal(mailModel.t('toast.moved.unnamed', { count: 2 }), '2 conversations déplacées vers un dossier')
    assert.equal(mailModel.t('toast.noUnread.unnamed'), 'Aucun message non lu dans le dossier')
  })
})

describe('folderName', () => {
  test('the English default of a role shows in the app language; the stored name is never changed', async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    const stored = { name: 'Drafts', role: 'drafts' }
    setLocale('en')
    assert.equal(folderName(stored), 'Drafts')
    setLocale('fr-CA')
    assert.equal(folderName(stored), 'Brouillons')
    assert.equal(stored.name, 'Drafts')
    for (const [name, role, french] of [
      ['Inbox', 'inbox', 'Boîte de réception'],
      ['Sent', 'sent', 'Envoyés'],
      ['Trash', 'trash', 'Corbeille'],
      ['Junk', 'junk', 'Pourriels'],
      ['Archive', 'archive', 'Archives'],
    ] as const)
      assert.equal(folderName({ name, role }), french)
  })

  test('a renamed folder, a folder without a role and another language’s name show their own name', async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    setLocale('fr-CA')
    assert.equal(folderName({ name: 'Mes envois', role: 'sent' }), 'Mes envois')
    assert.equal(folderName({ name: 'Drafts', role: null }), 'Drafts')
    assert.equal(folderName({ name: 'Brouillons', role: 'drafts' }), 'Brouillons')
    assert.equal(folderName({ name: 'drafts', role: 'drafts' }), 'drafts')
    assert.equal(folderName({ name: 'Inbox', role: 'important' }), 'Inbox')
  })
})

describe('errorText', () => {
  test('a JMAP error type has one sentence per language; any other error shows its English text', async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    assert.equal(errorText(new JmapError('forbidden', 'nope')), 'You are not allowed to do that.')
    assert.equal(errorText(new JmapError('mailboxHasEmail', 'x')), 'The folder is not empty')
    assert.equal(errorText(new JmapError('serverFail', 'boom')), 'boom')
    setLocale('fr-CA')
    assert.equal(errorText(new JmapError('forbidden', 'nope')), 'Vous n’avez pas le droit d’effectuer cette action.')
    assert.equal(errorText(new JmapError('network', 'x')), 'Impossible de joindre le serveur')
    assert.equal(errorText(new JmapError('serverFail', 'boom')), 'Une erreur est survenue (boom)')
    assert.equal(errorText(new Error('plain')), 'Une erreur est survenue (plain)')
    assert.equal(errorText('str'), 'Une erreur est survenue (str)')
  })

  test('the folder the webmail could not make is named by role, with the reason in the same language', async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    setLocale('fr-CA')
    const f = await fixture(1)
    try {
      const m = new MailModel(f.client)
      await m.start()
      const a = f.fake.account()
      // a folder with the standard name and another role: the server refuses a second one
      a.role('drafts').role = 'important'
      await m.loadMailboxes()
      await assert.rejects(m.roleMailbox('drafts'), (err: Error) => {
        assert.equal(
          err.message,
          `Impossible de créer le dossier «${NB}Brouillons${NB}»${NB}: Une erreur est survenue (alreadyExists)`,
        )
        assert.equal(errorText(err), err.message)
        return true
      })
    } finally {
      await f.close()
    }
  })
})

describe('search errors', () => {
  test('say what is wrong in the app language, and keep the operator as typed', async () => {
    await loadCatalogs('fr-CA', ['webmail-mail-model'])
    setLocale('fr-CA')
    const errors = parseSearch('in:nowhere before:xyz (a', { mailbox: () => undefined }).errors
    assert.deepEqual(errors, [
      `aucun dossier «${NB}nowhere${NB}»`,
      'impossible de lire before:xyz',
      'parenthèse fermante manquante',
    ])
    setLocale('en')
    assert.deepEqual(parseSearch('in:nowhere before:xyz (a', { mailbox: () => undefined }).errors, [
      'no folder "nowhere"',
      'cannot read before:xyz',
      'missing )',
    ])
    assert.deepEqual(parseSearch('a)').errors, ['unmatched )'])
  })
})
