import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { BookingApi, type BookingApiError, faultText } from '../../src/webmail/book.ts'
import { bookingVisitor } from '../../src/webmail/book.i18n.ts'
import { dateFormatter } from '../../src/webmail/format.ts'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', [bookingVisitor.name]), [])
})
after(() => setLocale('en'))

describe('the visitor app’s error text', () => {
  it('writes a sentence for each code in the language on screen', () => {
    setLocale('en')
    assert.equal(faultText('taken'), 'Someone just took that time. Pick another one.')
    assert.equal(faultText('rate-limited'), 'Too many requests. Try again later.')
    assert.equal(faultText('failed'), 'The booking could not be saved. Try again later.')
    setLocale('fr-CA')
    assert.equal(faultText('taken'), 'Quelqu’un vient de prendre cette plage horaire. Choisissez-en une autre.')
    assert.equal(faultText('not-found'), 'Cette réservation n’existe plus.')
    assert.equal(faultText('failed'), 'Impossible d’enregistrer la réservation. Réessayez plus tard.')
  })

  it('names the field, and takes its label from the catalog', () => {
    setLocale('en')
    assert.equal(faultText('invalid', { field: 'name', reason: 'required' }), 'name is required')
    assert.equal(
      faultText('invalid', { field: 'note', reason: 'too-long', params: { max: 2000 } }),
      'note is longer than 2000',
    )
    setLocale('fr-CA')
    assert.equal(faultText('invalid', { field: 'name', reason: 'required' }), 'Le champ nom est obligatoire.')
    assert.equal(faultText('invalid', { field: 'email', reason: 'text' }), 'Le champ courriel doit contenir du texte.')
    assert.equal(
      faultText('invalid', { field: 'note', reason: 'too-long', params: { max: 2000 } }),
      'Le champ note dépasse 2000 caractères.',
    )
    assert.equal(
      faultText('invalid', { field: 'note', reason: 'control' }),
      'Le champ note contient des caractères de contrôle.',
    )
    assert.equal(faultText('invalid', { field: 'email', reason: 'email' }), 'L’adresse courriel n’est pas valide.')
    assert.equal(faultText('invalid', { field: 'start', reason: 'start' }), 'Vérifiez le formulaire.')
    assert.equal(faultText('invalid'), 'Vérifiez le formulaire.')
  })

  it('counts the open bookings with the plural of the language', () => {
    const text = (max: number) => faultText('too-many', { params: { max } })
    setLocale('en')
    assert.match(text(1), /: 1 open booking per address\.$/)
    assert.match(text(3), /: 3 open bookings per address\.$/)
    setLocale('fr-CA')
    // French `one` covers 0 and 1
    assert.match(text(0), /: 0 réservation ouverte par adresse\.$/)
    assert.match(text(1), /: 1 réservation ouverte par adresse\.$/)
    assert.match(text(2), /: 2 réservations ouvertes par adresse\.$/)
  })

  it('reaches the visitor through the API client in the language on screen', async () => {
    const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })
    const api = (fetcher: typeof fetch) => new BookingApi('/book/x', fetcher)
    setLocale('fr-CA')
    await assert.rejects(
      api(answer(409, { error: 'taken', message: 'that time is no longer free' })).book({
        start: '',
        name: '',
        email: '',
        note: '',
        website: '',
      }),
      (err: BookingApiError) => err.code === 'taken' && err.message.startsWith('Quelqu’un'),
    )
    await assert.rejects(
      api(answer(400, { error: 'invalid', field: 'name', reason: 'required', message: 'name is required' })).slots(
        new Date(0),
        new Date(1),
      ),
      { code: 'invalid', field: 'name', message: 'Le champ nom est obligatoire.' },
    )
    setLocale('en')
  })
})

describe('the visitor app’s dates', () => {
  it('write the time of a slot in the language and the booking’s zone', () => {
    const at = new Date('2026-12-24T19:30:00Z')
    const time = (locale: string) =>
      dateFormatter({ timeZone: 'America/Toronto', hour: 'numeric', minute: '2-digit' }, locale).format(at)
    assert.equal(time('fr-CA'), '14 h 30')
    assert.match(time('en'), /^2:30\sPM$/)
    const day = (locale: string) =>
      dateFormatter({ timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }, locale).format(at)
    assert.equal(day('fr-CA'), 'jeudi 24 décembre')
    assert.equal(day('en'), 'Thursday, December 24')
  })
})
