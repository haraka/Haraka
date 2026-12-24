import assert from 'node:assert/strict'
import { before, describe, it } from 'node:test'
import { type AccountId, ServiceRegistry } from 'haraka/core'
import { languageOfRef, type LanguageOf } from '../../src/i18n-server.ts'
import { loadCatalogs, type Locale } from 'haraka/i18n'
import type { JCal } from '#groupware'
import { bookingLanguage, imipMail, languageFromServices } from '../../src/dav/scheduling/scheduler.ts'
import { decodeEncodedWords, mimeTree, parse } from '../mail-builder/support.ts'

const NB = '\u00a0'
const ICAL = new TextEncoder().encode('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')

const mail = (o: { method?: string; summary?: string; language?: Locale }) =>
  imipMail({
    from: 'alice@example.test',
    to: 'bob@example.test',
    method: 'REQUEST',
    summary: 'Planification',
    ical: ICAL,
    messageId: '<imip.1@example.test>',
    date: Date.UTC(2026, 11, 24, 15, 30),
    ...o,
  })

const subjectOf = (raw: Uint8Array) => decodeEncodedWords(parse(raw).header('Subject') as string)

describe('the iMIP Subject words', () => {
  before(() => loadCatalogs('fr-CA', ['imip-mail']))

  const FRENCH: Record<string, string> = {
    REQUEST: 'Invitation',
    CANCEL: 'Annulé',
    REPLY: 'Réponse',
    REFRESH: 'Demande d’actualisation',
    COUNTER: 'Contre-proposition',
    DECLINECOUNTER: 'Contre-proposition refusée',
  }
  const ENGLISH: Record<string, string> = {
    REQUEST: 'Invitation',
    CANCEL: 'Cancelled',
    REPLY: 'Reply',
    REFRESH: 'Refresh',
    COUNTER: 'Counter proposal',
    DECLINECOUNTER: 'Counter proposal declined',
  }

  for (const method of Object.keys(ENGLISH)) {
    it(`${method}: English and fr-CA, the summary part repeating the Subject`, async () => {
      for (const [language, word, colon] of [
        ['en', ENGLISH[method], ':'],
        ['fr-CA', FRENCH[method], `${NB}:`],
      ] as const) {
        const raw = mail({ method, language })
        const subject = `${word}${colon} Planification`
        assert.equal(subjectOf(raw), subject)
        assert.equal(parse(raw).header('Content-Language'), language)
        const tree = await mimeTree(raw)
        assert.equal((await tree.decoded(tree.root.children[0] as never)).toString(), `${subject}\r\n`)
        assert.equal(tree.root.children[1]?.contentType.params.method, method)
      }
    })
  }

  it('names a method it has no word for, with the French space before the colon', () => {
    assert.equal(subjectOf(mail({ method: 'PUBLISH', language: 'fr-CA' })), `PUBLISH${NB}: Planification`)
    assert.equal(subjectOf(mail({ method: 'PUBLISH', language: 'en' })), 'PUBLISH: Planification')
  })

  it('writes no Content-Language when the caller names no language, and English words', () => {
    const raw = mail({})
    assert.equal(parse(raw).header('Content-Language'), undefined)
    assert.equal(subjectOf(raw), 'Invitation: Planification')
  })

  it('folds a long French Subject into encoded words of at most 75 characters on lines of at most 78', () => {
    const summary = 'Réunion de planification de l’équipe : revue des échéanciers du premier trimestre'
    for (const method of ['REQUEST', 'DECLINECOUNTER']) {
      const raw = mail({ method, summary, language: 'fr-CA' })
      const head = parse(raw)
      assert.equal(subjectOf(raw), `${FRENCH[method]}${NB}: ${summary}`)
      const words = (head.header('Subject') as string).match(/=\?UTF-8\?[BQ]\?[^?]*\?=/g) ?? []
      assert.ok(words.length > 1, 'the Subject is split into several words')
      for (const word of words) assert.ok(word.length <= 75, word)
      for (const line of head.lines) assert.ok(line.length <= 78, line)
      assert.ok(
        Buffer.from(raw)
          .subarray(0, Buffer.from(raw).indexOf('\r\n\r\n'))
          .every((b) => b < 0x80),
      )
    }
  })

  it('prints a summary as it is, whatever it holds', () => {
    const summary = '{method} $& {summary} $1'
    assert.equal(subjectOf(mail({ summary, language: 'fr-CA' })), `Invitation${NB}: ${summary}`)
  })
})

describe('bookingLanguage', () => {
  const ical = (value: string, jsptr = 'harakamail.com:booking'): JCal => [
    'vcalendar',
    [],
    [['vevent', [['jsprop', { jsptr }, 'text', value]], []]],
  ]
  it('reads the language of the booking property', () => {
    assert.equal(bookingLanguage(ical('{"page":"p","language":"fr-CA"}')), 'fr-CA')
    assert.equal(bookingLanguage(ical('{"page":"p","language":"fr"}')), 'fr-CA')
    assert.equal(bookingLanguage(ical('{"page":"p","language":"en"}')), 'en')
  })
  it('has none for a booking without a language, a language without a catalog, or other data', () => {
    assert.equal(bookingLanguage(ical('{"page":"p"}')), null)
    assert.equal(bookingLanguage(ical('{"page":"p","language":"de"}')), null)
    assert.equal(bookingLanguage(ical('{"page":"p","language":7}')), null)
    assert.equal(bookingLanguage(ical('null')), null)
    assert.equal(bookingLanguage(ical('not json')), null)
    assert.equal(bookingLanguage(ical('{"language":"fr-CA"}', 'harakamail.com:other')), null)
    assert.equal(bookingLanguage(['vcalendar', [], []]), null)
  })
})

describe('the scheduler’s language seam from the services', () => {
  const account = 'acct-alice' as AccountId
  it('asks the language service, and says English without one', async () => {
    const services = new ServiceRegistry()
    assert.equal(await languageFromServices(services)(account), 'en')
    services.provide(languageOfRef, {
      forAccount: async (a: AccountId) => (a === account ? 'fr-CA' : 'en'),
    } as unknown as LanguageOf)
    assert.equal(await languageFromServices(services)(account), 'fr-CA')
    assert.equal(await languageFromServices(services)('acct-bob' as AccountId), 'en')
  })
})
