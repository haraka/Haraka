import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { bookingOwner } from '../../src/webmail/booking-owner.i18n.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { BookingModel, newPage, WEEKDAYS, weekdayLabel, weekdayName } from '../../src/webmail/state/booking.ts'
import { BOB, type GroupwareServer, startGroupware } from './support/groupware-server.ts'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-booking-owner']), [])
})
after(() => setLocale('en'))

describe('the booking owner text in French', () => {
  it('names the weekdays from Intl, in the language on screen', () => {
    setLocale('en')
    assert.deepEqual(WEEKDAYS.map(weekdayName), [
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday',
    ])
    setLocale('fr-CA')
    assert.deepEqual(WEEKDAYS.map(weekdayName), [
      'lundi',
      'mardi',
      'mercredi',
      'jeudi',
      'vendredi',
      'samedi',
      'dimanche',
    ])
  })

  it('capitalises a weekday that stands alone, and no other', () => {
    setLocale('fr-CA')
    assert.equal(weekdayLabel('su'), 'Dimanche')
    assert.equal(bookingOwner.t('hours.from', { day: weekdayName('su') }), 'Heure de début, dimanche')
    assert.equal(
      bookingOwner.t('hours.remove', { day: weekdayName('mo'), start: '09:00', end: '17:00' }),
      'Retirer la plage horaire du lundi, de 09:00 à 17:00',
    )
    setLocale('en')
    assert.equal(bookingOwner.t('hours.from', { day: weekdayName('su') }), 'Sunday from')
  })

  it('keeps the unit next to its number with a no-break space', () => {
    assert.equal(bookingOwner.in('fr-CA').t('minutes', { minutes: 30 }), '30\u00a0min')
    assert.equal(bookingOwner.in('en').t('minutes', { minutes: 30 }), '30 min')
  })
})

describe('the booking model explains refusals in the language', () => {
  let gw: GroupwareServer
  let client: JmapClient
  before(async () => {
    gw = await startGroupware()
    client = await gw.client()
  })
  after(() => gw.close())

  it('names the fields in French and joins them with et', async () => {
    setLocale('fr-CA')
    const model = new BookingModel(client)
    await assert.rejects(model.create({ ...newPage('UTC'), slug: 'x', title: '', duration: 1 }), {
      message: 'Vérifiez les champs suivants\u00a0: adresse, titre et durée.',
    })
    const page = await model.create({ ...newPage('UTC'), slug: 'alice-fr', title: 'Bonjour' })
    const bob = new BookingModel(await gw.client(BOB))
    await assert.rejects(bob.create({ ...newPage('UTC'), slug: 'alice-fr', title: 'Moi' }), {
      message: 'Cette adresse est déjà utilisée. Choisissez-en une autre.',
    })
    await model.destroy(page.id)
  })

  it('sorts the pages by title in the alphabet of the language', async () => {
    const model = new BookingModel(client)
    const made = []
    for (const [slug, title] of [
      ['zed', 'Zèbre'],
      ['eve', 'Éclair'],
      ['abe', 'Abeille'],
    ] as const)
      made.push(await model.create({ ...newPage('UTC'), slug, title }))
    await model.load()
    assert.deepEqual(
      model.store.get().pages.map((p) => p.title),
      ['Abeille', 'Éclair', 'Zèbre'],
    )
    for (const p of made) await model.destroy(p.id)
  })
})
