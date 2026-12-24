import assert from 'node:assert/strict'
import { afterEach, before, describe, it } from 'node:test'
import { loadCatalogs, namespaces, setLocale } from 'haraka/i18n'
import { settingsFromForm } from '../../src/admin-ui/lists.ts'
import {
  mailboxText,
  policyFromForm,
  ROLES,
  type RunReport,
  roleName,
  runSummary,
  scopeText,
} from '../../src/admin-ui/retention.ts'
import { importSummary } from '../../src/admin-ui/suppression.ts'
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
const report = (over: Partial<RunReport>): RunReport =>
  ({
    dryRun: false,
    messages: 0,
    bytes: 0,
    accounts: 0,
    archived: 0,
    held: 0,
    tombstones: 0,
    errors: [],
    ...over,
  }) as RunReport

describe('the run summary of a retention run', () => {
  it('counts messages and accounts each with its own plural, in English', () => {
    assert.equal(runSummary(report({ messages: 1, accounts: 1 })), 'Deleted 1 message (0 B) in 1 account')
    assert.equal(runSummary(report({ messages: 2, accounts: 1 })), 'Deleted 2 messages (0 B) in 1 account')
    assert.equal(
      runSummary(report({ dryRun: true, messages: 1, accounts: 2 })),
      'Would delete 1 message (0 B) in 2 accounts',
    )
  })

  it('reads 0 and 1 as singular in French, and puts the participle after its noun', () => {
    setLocale('fr-CA')
    assert.equal(runSummary(report({ messages: 0, accounts: 0 })), `0 message supprimé (0${NB}o) dans 0 compte`)
    assert.equal(runSummary(report({ messages: 1, accounts: 1 })), `1 message supprimé (0${NB}o) dans 1 compte`)
    assert.equal(runSummary(report({ messages: 2, accounts: 3 })), `2 messages supprimés (0${NB}o) dans 3 comptes`)
    assert.equal(
      runSummary(report({ dryRun: true, messages: 1, accounts: 1 })),
      `1 message serait supprimé (0${NB}o) dans 1 compte`,
    )
    assert.equal(
      runSummary(report({ dryRun: true, messages: 5, accounts: 2 })),
      `5 messages seraient supprimés (0${NB}o) dans 2 comptes`,
    )
  })

  it('adds each part that is not zero, with its own plural, in the language on screen', () => {
    const all = report({ messages: 3, bytes: 2048, accounts: 2, archived: 1, held: 1, tombstones: 1, errors: ['x'] })
    setLocale('fr-CA')
    assert.equal(
      runSummary(all),
      `3 messages supprimés (2${NB}Ko) dans 2 comptes, 1 archivé, 1 compte ignoré (conservation à des fins juridiques), 1 marqueur de suppression purgé, 1 erreur`,
    )
    assert.equal(
      runSummary({ ...all, archived: 2, held: 2, tombstones: 2, errors: ['x', 'y'] }),
      `3 messages supprimés (2${NB}Ko) dans 2 comptes, 2 archivés, 2 comptes ignorés (conservation à des fins juridiques), 2 marqueurs de suppression purgés, 2 erreurs`,
    )
  })

  it('groups large counts the way the language does', () => {
    assert.equal(runSummary(report({ messages: 1234, accounts: 1 })), 'Deleted 1,234 messages (0 B) in 1 account')
    setLocale('fr-CA')
    assert.equal(
      runSummary(report({ messages: 1234, accounts: 1 })),
      `1${NB}234 messages supprimés (0${NB}o) dans 1 compte`,
    )
  })

  it('is pseudo-localized in the pseudo-language', () => {
    setLocale('en-XA')
    assert.match(runSummary(report({ messages: 2, accounts: 2 })), /^\[.*\]/)
  })
})

describe('the special-use mailboxes of a policy', () => {
  it('send the English role as the value whatever the language, and show it by name', () => {
    assert.deepEqual(
      ROLES.map((r) => r.value),
      ['Trash', 'Junk', 'Sent', 'Drafts', 'Archive'],
    )
    setLocale('fr-CA')
    assert.deepEqual(
      ROLES.map((r) => roleName(r.value)),
      ['Corbeille', 'Pourriels', 'Envoyés', 'Brouillons', 'Archives'],
    )
    assert.deepEqual(policyFromForm({ scope: 'install', mailbox: 'Junk', days: '5' }), {
      scope: { type: 'install' },
      mailbox: { type: 'role', role: 'Junk' },
      days: 5,
      archive: false,
    })
  })

  it('name every special use the server accepts, with or without the backslash', () => {
    const roles = [
      'All',
      'Archive',
      'Drafts',
      'Flagged',
      'Junk',
      'Sent',
      'Trash',
      'Important',
      'Snoozed',
      'Scheduled',
      'Memos',
    ]
    setLocale('fr-CA')
    for (const role of roles) {
      const text = mailboxText({ type: 'role', role: `\\${role}` })
      assert.match(text, /\(usage spécial\)$/, role)
      assert.notEqual(text, `${role} (usage spécial)`, role)
      assert.equal(mailboxText({ type: 'role', role }), text, role)
    }
    assert.equal(mailboxText({ type: 'role', role: '\\Trash' }), 'Corbeille (usage spécial)')
    assert.equal(mailboxText({ type: 'role', role: '\\Unknown' }), 'Unknown (usage spécial)')
  })

  it('show a mailbox chosen by name as it is', () => {
    setLocale('fr-CA')
    assert.equal(mailboxText({ type: 'name', name: 'Lists/haraka' }), 'Lists/haraka')
    assert.equal(mailboxText({ type: 'all' }), 'Tous les dossiers')
  })
})

describe('retention text in French', () => {
  it('names the scope of a policy or a hold', () => {
    setLocale('fr-CA')
    assert.equal(scopeText({ type: 'install' }), 'Tout le monde')
    assert.equal(scopeText({ type: 'tenant', tenant: 't1' }), 'Locataire t1')
    assert.equal(scopeText({ type: 'principal', principal: 'p1', name: 'a@b' }), 'a@b')
  })

  it('says what to fix in a policy form', () => {
    setLocale('fr-CA')
    assert.equal(
      policyFromForm({ scope: 'tenant', mailbox: 'all', days: '1' }),
      'Indiquez le locataire ou le compte visé par la politique.',
    )
    assert.equal(
      policyFromForm({ scope: 'install', mailbox: 'name', days: '1' }),
      'Saisissez le nom du dossier, par exemple Lists/haraka.',
    )
    assert.equal(
      policyFromForm({ scope: 'install', mailbox: 'all', days: '0.5' }),
      'Saisissez un nombre entier de jours, 1 ou plus.',
    )
  })
})

describe('the answer of a suppression import', () => {
  const skipped = (n: number) => ({
    added: 0,
    invalid: Array.from({ length: n }, (_, i) => ({ line: i + 1, error: 'x' })),
  })

  it('counts entries and lines with their own plurals', () => {
    assert.equal(importSummary({ added: 1, invalid: [] }), '1 entry added')
    assert.equal(importSummary({ added: 0, invalid: [] }), '0 entries added')
    assert.equal(importSummary({ ...skipped(2), added: 2 }), '2 entries added; 2 lines skipped')
    setLocale('fr-CA')
    assert.equal(importSummary({ added: 0, invalid: [] }), '0 entrée ajoutée')
    assert.equal(importSummary({ added: 1, invalid: [] }), '1 entrée ajoutée')
    assert.equal(importSummary({ added: 2, invalid: [] }), '2 entrées ajoutées')
    assert.equal(importSummary({ ...skipped(1), added: 1 }), '1 entrée ajoutée; 1 ligne ignorée')
    assert.equal(importSummary({ ...skipped(3), added: 4 }), '4 entrées ajoutées; 3 lignes ignorées')
  })
})

describe('the language of a mailing list', () => {
  it('goes to the API as the form has it, and is left out when the form has none', () => {
    assert.equal(settingsFromForm({ language: 'fr-CA' }).language, 'fr-CA')
    assert.equal(settingsFromForm({ language: 'en' }).language, 'en')
    assert.equal(settingsFromForm({ language: '' }).language, '')
    assert.equal('language' in JSON.parse(JSON.stringify(settingsFromForm({}))), false)
  })
})
