import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { SIGN_IN_HINT } from '../../src/auth/web/sign-in-hint.ts'
import { AuthClient } from '../../src/webmail/auth.ts'
import { signin } from '../../src/webmail/auth.i18n.ts'
import { folderLabel, folderPath, foldForSearch } from '../../src/webmail/folders.ts'
import { folders } from '../../src/webmail/folders.i18n.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { jmapText } from '../../src/webmail/jmap/client.i18n.ts'
import type { Mailbox } from '../../src/webmail/jmap/types.ts'
import {
  CALENDAR_SHORTCUTS,
  CONTACTS_SHORTCUTS,
  FILES_SHORTCUTS,
  SHORTCUTS,
  shortcutKeys,
  shortcutLabel,
} from '../../src/webmail/keys.ts'
import { shortcuts } from '../../src/webmail/keys.i18n.ts'
import { type UploadItem, uploadSummary } from '../../src/webmail/state/uploads.ts'
import { uploadText } from '../../src/webmail/state/uploads.i18n.ts'
import { mailIndicator } from '../../ui/webmail/mail-indicator.ts'
import { shell } from '../../ui/webmail/shell.i18n.ts'
import { type Tab, TabBadge, tabTitle } from '../../ui/webmail/tab-badge.ts'

const NAMES = [signin, folders, jmapText, shortcuts, uploadText, shell].map((n) => n.name)

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', NAMES), [])
})
afterEach(() => setLocale('en'))

const NB = '\u00a0'

const folder = (id: string, name: string, role: string | null, parentId: string | null = null): Mailbox =>
  ({
    id,
    name,
    role,
    parentId,
    sortOrder: 0,
    totalEmails: 0,
    unreadEmails: 0,
    totalThreads: 0,
    unreadThreads: 0,
  }) as Mailbox

describe('shortcut tables', () => {
  it('write the key names of the language on screen and leave the letters alone', () => {
    const mail = Object.fromEntries(SHORTCUTS.map(([keys, command]) => [command, shortcutKeys(keys)]))
    assert.equal(mail.open, 'o / Enter')
    assert.equal(mail.back, 'u / Esc')
    assert.equal(mail.markRead, 'Shift+I')
    assert.equal(mail.send, 'Ctrl+Enter')
    assert.equal(mail.goInbox, 'g i / g d / g s / g a / g t')
    assert.equal(mail.selectAll, '* a')
    setLocale('fr-CA')
    const french = Object.fromEntries(SHORTCUTS.map(([keys, command]) => [command, shortcutKeys(keys)]))
    assert.equal(french.open, 'o / Entrée')
    assert.equal(french.back, 'u / Échap')
    assert.equal(french.markRead, 'Maj+I')
    assert.equal(french.extendDown, 'Maj+↓ / Maj+↑')
    assert.equal(french.send, 'Ctrl+Entrée')
    assert.equal(french.goInbox, 'g i / g d / g s / g a / g t')
    assert.equal(french.selectAll, '* a')
  })

  it('keep the groups of a table that lists two pairs, and the names of a file shortcut', () => {
    const files = Object.fromEntries(FILES_SHORTCUTS.map(([keys, command]) => [command, shortcutKeys(keys)]))
    assert.equal(files.next, 'j / ↓, k / ↑')
    assert.equal(files.delete, '# / Delete')
    assert.equal(files.rename, 'r / F2')
    setLocale('fr-CA')
    const french = Object.fromEntries(FILES_SHORTCUTS.map(([keys, command]) => [command, shortcutKeys(keys)]))
    assert.equal(french.next, 'j / ↓, k / ↑')
    assert.equal(french.delete, '# / Suppr')
    assert.equal(french.rename, 'r / F2')
    assert.equal(french.selectAll, '* a / Ctrl+A')
  })

  it('describe every row in both languages', () => {
    for (const locale of ['en', 'fr-CA'] as const) {
      setLocale(locale)
      for (const [, command, label] of [...SHORTCUTS, ...CALENDAR_SHORTCUTS, ...CONTACTS_SHORTCUTS, ...FILES_SHORTCUTS])
        assert.ok(shortcutLabel(label).length > 0, `${locale} ${command}`)
    }
    setLocale('en')
    assert.equal(shortcutLabel('mail.compose'), 'Compose')
    setLocale('fr-CA')
    assert.equal(shortcutLabel('mail.compose'), 'Rédiger')
  })
})

describe('folder names', () => {
  const inbox = folder('1', 'Inbox', 'inbox')
  const archive = folder('2', 'Archive', 'archive')
  const mine = folder('3', 'Archive', null)
  const renamed = folder('4', 'Courrier', 'inbox')

  it('show the names as stored in English', () => {
    assert.equal(folderLabel(folder('1', 'INBOX', 'inbox')), 'INBOX')
    assert.equal(folderLabel(archive), 'Archive')
  })

  it('show a default folder by its role in French, and a renamed or created folder as it is', () => {
    setLocale('fr-CA')
    assert.equal(folderLabel(inbox), 'Boîte de réception')
    assert.equal(folderLabel(folder('1', 'INBOX', 'inbox')), 'Boîte de réception')
    assert.equal(folderLabel(archive), 'Archives')
    assert.equal(folderLabel(folder('5', 'Junk', 'junk')), 'Pourriels')
    assert.equal(folderLabel(mine), 'Archive')
    assert.equal(folderLabel(renamed), 'Courrier')
    assert.equal(folderLabel(folder('6', 'Important', 'important')), 'Important')
  })

  it('write a path with the label of each folder', () => {
    const all = [archive, folder('7', '2027', null, '2')]
    assert.equal(folderPath(all[1] as Mailbox, all), 'Archive/2027')
    setLocale('fr-CA')
    assert.equal(folderPath(all[1] as Mailbox, all), 'Archives/2027')
  })

  it('search without accents or capitals', () => {
    assert.equal(foldForSearch('Boîte de Réception'), 'boite de reception')
  })
})

describe('the upload summary', () => {
  const item = (state: UploadItem['state'], progress = 0): UploadItem =>
    ({ id: 1, state, progress, name: 'a', size: 1, attempts: 0, mode: null }) as UploadItem

  it('counts files in English', () => {
    assert.equal(uploadSummary([item('done')]), 'Uploaded 1 file')
    assert.equal(uploadSummary([item('done'), item('done')]), 'Uploaded 2 files')
    assert.equal(uploadSummary([item('conflict')]), '1 file needs your answer')
    assert.equal(uploadSummary([item('conflict'), item('conflict')]), '2 files need your answer')
    assert.equal(uploadSummary([item('error')]), '1 could not be uploaded')
    assert.equal(uploadSummary([item('done'), item('uploading', 0.5)]), 'Uploading 2 of 2 · 75%')
  })

  it('agrees the French count: 0 and 1 are singular', () => {
    setLocale('fr-CA')
    assert.equal(uploadSummary([]), '0 fichier téléversé')
    assert.equal(uploadSummary([item('done')]), '1 fichier téléversé')
    assert.equal(uploadSummary([item('done'), item('done')]), '2 fichiers téléversés')
    assert.equal(uploadSummary([item('conflict')]), '1 fichier attend votre réponse')
    assert.equal(uploadSummary([item('conflict'), item('conflict')]), '2 fichiers attendent votre réponse')
    assert.equal(uploadSummary([item('error')]), '1 fichier n’a pas pu être téléversé')
    assert.equal(uploadSummary([item('refused'), item('error')]), '2 fichiers n’ont pas pu être téléversés')
  })

  it('writes the percentage with the space French puts before the sign', () => {
    setLocale('fr-CA')
    assert.equal(uploadSummary([item('done'), item('uploading', 0.5)]), `Téléversement du fichier 2 sur 2 · 75${NB}%`)
  })

  it('has conflict counts that agree', () => {
    assert.equal(uploadText.t('conflict.all', { count: 1 }), 'Do this for the next 1 conflict')
    assert.equal(uploadText.t('conflict.all', { count: 3 }), 'Do this for the next 3 conflicts')
    setLocale('fr-CA')
    assert.equal(uploadText.t('conflict.all', { count: 1 }), 'Faire de même pour 1 autre conflit')
    assert.equal(uploadText.t('conflict.all', { count: 3 }), 'Faire de même pour 3 autres conflits')
  })
})

describe('the unread count', () => {
  it('agrees in French, where 0 and 1 are singular', () => {
    setLocale('fr-CA')
    assert.equal(mailIndicator(1, false)?.label, '1 non lu')
    assert.equal(mailIndicator(2, false)?.label, '2 non lus')
    assert.equal(mailIndicator(1234, false)?.label, `1${NB}234 non lus`)
    assert.equal(shell.t('unread.count', { count: 0 }), '0 non lu')
  })

  it('writes the number as the language does', () => {
    assert.equal(mailIndicator(1234, false)?.label, '1,234 unread')
  })
})

describe('the admin task count', () => {
  it('agrees in French, where 0 and 1 are singular', () => {
    assert.equal(shell.t('tasks.waiting', { count: 1 }), '1 task waiting in the admin panel')
    assert.equal(shell.t('tasks.waiting', { count: 2 }), '2 tasks waiting in the admin panel')
    setLocale('fr-CA')
    assert.equal(shell.t('tasks.waiting', { count: 0 }), '0 tâche en attente dans le panneau d’administration')
    assert.equal(shell.t('tasks.waiting', { count: 1 }), '1 tâche en attente dans le panneau d’administration')
    assert.equal(shell.t('tasks.waiting', { count: 2 }), '2 tâches en attente dans le panneau d’administration')
    assert.equal(
      shell.t('account.labelTasks', { user: 'alice@example.com', tasks: shell.t('tasks.waiting', { count: 2 }) }),
      'Compte alice@example.com, 2 tâches en attente dans le panneau d’administration',
    )
  })
})

describe('the tab title', () => {
  it('names the Inbox in the language on screen', () => {
    assert.equal(tabTitle('Haraka', 3), 'Inbox (3) – Haraka')
    setLocale('fr-CA')
    assert.equal(tabTitle('Haraka', 3), 'Boîte de réception (3) – Haraka')
    assert.equal(tabTitle('Haraka', 100), 'Boîte de réception (99+) – Haraka')
  })

  it('is written again after a language change, with the count unchanged', () => {
    const titles: string[] = []
    const tab: Tab = { title: (t) => void titles.push(t), icon: () => {} }
    const badge = new TabBadge(tab)
    badge.site('Haraka')
    badge.count(2)
    badge.count(2)
    setLocale('fr-CA')
    badge.refresh()
    badge.refresh()
    assert.deepEqual(titles, ['Haraka', 'Inbox (2) – Haraka', 'Boîte de réception (2) – Haraka'])
  })
})

describe('sign-in errors', () => {
  const answer = (status: number, body: unknown = {}) =>
    new AuthClient('/auth', { fetch: async () => new Response(JSON.stringify(body), { status }) })
  const failure = async (c: AuthClient, totp?: string): Promise<string> =>
    c.login('a@example.org', 'x', totp).then(
      () => assert.fail('signed in'),
      (e: Error) => e.message,
    )

  it('say it in English, then the hint every sign-in failure carries', async () => {
    assert.equal(await failure(answer(401)), `Wrong username or password. ${SIGN_IN_HINT}`)
    assert.equal(await failure(answer(401), '123456'), `Wrong password or code. ${SIGN_IN_HINT}`)
    assert.equal(await failure(answer(429)), `Too many attempts; try again later. ${SIGN_IN_HINT}`)
    assert.equal(await failure(answer(500)), `Sign-in failed (500). ${SIGN_IN_HINT}`)
    assert.equal(await failure(answer(401, { type: 'totp-required' })), 'Enter the code from your authenticator app')
  })

  it('say it in French', async () => {
    setLocale('fr-CA')
    const hint = signin.t('hint')
    assert.match(hint, /^Vérifiez votre mot de passe\./)
    assert.equal(await failure(answer(401)), `Nom d’utilisateur ou mot de passe incorrect. ${hint}`)
    assert.equal(await failure(answer(500)), `Échec de la connexion (500). ${hint}`)
    assert.equal(
      await failure(answer(401, { type: 'totp-required' })),
      'Saisissez le code de votre application d’authentification',
    )
    await assert.rejects(answer(502).session(), { message: 'Le service de connexion a répondu 502' })
    await assert.rejects(answer(500).signOutEverywhere(), { message: 'Impossible de vous déconnecter partout (500)' })
  })

  it('keep the hint in step with the one the server pages show', () => {
    assert.equal(signin.en.hint, SIGN_IN_HINT)
  })
})

describe('JMAP client messages', () => {
  it('say a missing session in the language on screen', async () => {
    const client = new JmapClient({ sessionUrl: '/jmap', fetch: async () => new Response('', { status: 401 }) })
    await assert.rejects(client.connect(), { type: 'unauthenticated', message: 'the session has expired' })
    setLocale('fr-CA')
    await assert.rejects(client.connect(), { type: 'unauthenticated', message: 'la session a expiré' })
  })
})
