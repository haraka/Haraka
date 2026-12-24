import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { emptyDraft } from '../../src/webmail/compose.ts'
import type { Id, SetResponse } from '../../src/webmail/jmap/types.ts'
import { scheduleProblem, sendTime } from '../../src/webmail/schedule.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { PendingSends } from '../../src/webmail/state/pending-sends.ts'
import { type Fixture, fixture } from './support/fixture.ts'
import { ManualTimers } from './support/manual-timers.ts'
import { BOB, type GroupwareServer, startGroupware } from './support/groupware-server.ts'

const NB = '\u00a0'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-compose', 'webmail-mail-model']), [])
})
afterEach(() => setLocale('en'))

describe('compose in French', () => {
  let f: Fixture
  let m: MailModel
  let timers: ManualTimers
  beforeEach(async () => {
    f = await fixture(5, { maxDelayedSend: 30 * 86_400 })
    m = new MailModel(f.client)
    await m.start()
    timers = new ManualTimers()
    setLocale('fr-CA')
  })
  afterEach(() => f.close())

  const controller = (to: string, extra: Partial<ReturnType<typeof emptyDraft>> = {}) =>
    new ComposeController(m, { ...emptyDraft(), to, ...extra }, { timers, undoSendMs: 0 })

  test('the reasons a draft cannot go out', () => {
    assert.equal(controller('').problem(), 'Ajoutez au moins une personne destinataire')
    assert.equal(controller('nope').problem(), `Adresse courriel non valide${NB}: nope`)
    assert.equal(controller('a, b').problem(), `Adresses courriel non valides${NB}: a et b`)
    assert.equal(controller('a, b, c').problem(), `Adresses courriel non valides${NB}: a, b et c`)
    m.store.set({ identities: [] })
    assert.equal(controller('x@example.org').problem(), 'Aucune identité d’envoi disponible')
  })

  test('the plural follows the count of addresses, in English too', () => {
    setLocale('en')
    assert.equal(controller('nope').problem(), 'Not an email address: nope')
    assert.equal(controller('a, b').problem(), 'Not an email address: a and b')
  })

  test('a send and a scheduled send are announced in French', async () => {
    assert.equal(await controller('bob@example.net').send(), true)
    assert.equal(m.state.toast?.message, 'Message envoyé')
    const at = Date.UTC(2026, 11, 25, 13, 0)
    assert.equal(await controller('bob@example.net').sendLater(at), true)
    assert.equal(m.state.toast?.message, `Envoi programmé pour le ${sendTime(at)}`)
    assert.match(m.state.toast?.message ?? '', /^Envoi programmé pour le \d+ déc\. 2026, \d+ h \d\d$/)
  })

  test('a late undo says the message left', async () => {
    const c = new ComposeController(m, { ...emptyDraft(), to: 'bob@example.net' }, { timers, undoSendMs: 10_000 })
    await c.send()
    f.fake.releaseHeld()
    await c.undoSend()
    assert.equal(m.state.toast?.message, `Trop tard pour annuler${NB}: le message a été envoyé`)
  })

  test('an upload that fails names the file in guillemets', async () => {
    const c = controller('bob@example.net')
    f.fake.failNext = 1
    await c.attach(new Blob(['abc']), 'c.bin')
    assert.match(c.state.error ?? '', new RegExp(`^Impossible de joindre «${NB}c\\.bin${NB}»${NB}: `))
  })

  test('the summary of a send on its way names the people and counts the rest', () => {
    const pending = new PendingSends({ reopen: () => {}, timers })
    const c = new ComposeController(
      m,
      { ...emptyDraft(), to: 'Ann <ann@example.net>, bob@example.net, carol@example.net', subject: 'Budget' },
      { timers, undoSendMs: 5000, announceSent: false },
    )
    pending.start(c)
    assert.equal(pending.items[0]?.summary, 'À Ann, bob@example.net +1 · Budget')
    const quiet = new ComposeController(m, { ...emptyDraft(), cc: 'dee@example.net' }, { timers, undoSendMs: 0 })
    pending.start(quiet)
    assert.equal(pending.items[1]?.summary, 'À dee@example.net · (sans objet)')
  })
})

describe('the server holds mail for a number of days', () => {
  const now = Date.UTC(2026, 11, 1)

  test('one day and several, in both languages', async () => {
    await loadCatalogs('fr-CA', ['webmail-compose'])
    const far = now + 40 * 86_400_000
    assert.equal(scheduleProblem(far, now, 86_400), 'The server holds mail for at most 1 day')
    assert.equal(scheduleProblem(far, now, 2 * 86_400), 'The server holds mail for at most 2 days')
    setLocale('fr-CA')
    assert.equal(scheduleProblem(far, now, 86_400), 'Le serveur peut retenir un message pendant 1 jour au plus')
    assert.equal(scheduleProblem(far, now, 30 * 86_400), 'Le serveur peut retenir un message pendant 30 jours au plus')
    assert.equal(
      scheduleProblem(now + 1000, now, 3600),
      'Choisissez une heure au moins une minute après l’heure actuelle',
    )
    assert.equal(scheduleProblem(far, now, 0), 'Ce serveur ne permet pas de programmer l’envoi')
  })

  test('the time of a send follows the language on screen, 24-hour in French', () => {
    const at = Date.UTC(2026, 11, 25, 13, 5)
    setLocale('en')
    assert.match(sendTime(at), /Dec 2[45], 2026/)
    setLocale('fr-CA')
    assert.match(sendTime(at), /^2[45] déc\. 2026.* \d{1,2} h 05$/)
  })
})

describe('a message the server could not file in Sent, in French', () => {
  let server: GroupwareServer
  before(async () => {
    server = await startGroupware()
  })
  after(() => server.close())

  test('the reason stays the server’s own words, in parentheses', async () => {
    const client = await server.client(BOB)
    const m = new MailModel(client)
    await m.start()
    const res = await client.call<SetResponse<unknown>>('Mailbox/set', {
      destroy: [m.mailbox('sent')?.id as Id],
      onDestroyRemoveEmails: true,
    })
    assert.equal(res.destroyed?.length, 1)
    setLocale('fr-CA')
    const c = new ComposeController(m, { ...emptyDraft(), to: 'bob@cal.test', body: 'hi' }, { undoSendMs: 0 })
    assert.equal(await c.send(), true)
    assert.equal(m.state.toast?.error, true)
    assert.match(
      m.state.toast?.message ?? '',
      /^Message envoyé, mais il n’a pas été classé dans le dossier Envoyés \(.+\)$/,
    )
  })
})
