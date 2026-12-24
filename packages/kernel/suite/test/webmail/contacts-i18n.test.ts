import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import {
  type Card,
  cardErrors,
  compareCards,
  displayName,
  emptyCardForm,
  groupByInitial,
} from '../../src/webmail/card.ts'
import { contactText } from '../../src/webmail/contacts.i18n.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { ContactsModel } from '../../src/webmail/state/contacts.ts'
import { type GroupwareServer, startGroupware } from './support/groupware-server.ts'

const named = (full: string): Card => ({ id: full, addressBookIds: { B: true }, name: { full } })
const order = (names: string[]): string[] => names.map(named).toSorted(compareCards).map(displayName)

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-contacts']), [])
})
after(() => setLocale('en'))

describe('the contacts text in French', () => {
  it('writes the name placeholder and the form errors in French', () => {
    setLocale('fr-CA')
    assert.equal(displayName({ id: 'x', addressBookIds: {} }), '(sans nom)')
    const form = { ...emptyCardForm('B'), emails: [{ value: 'nope', label: '' }] }
    assert.deepEqual(cardErrors({ ...form, bookId: '' }), [
      'Adresse courriel non valide\u00a0: nope',
      'Choisissez un carnet d’adresses',
    ])
    assert.deepEqual(cardErrors(emptyCardForm('B')), ['Saisissez un nom, une organisation ou une adresse courriel'])
  })

  it('the one form covers 0 and 1; two or more are plural, and the list ends with et', () => {
    const fr = contactText.in('fr-CA')
    const say = (count: number) => fr.t('error.badEmail', { count, addresses: 'a, b' })
    assert.equal(say(0), 'Adresse courriel non valide\u00a0: a, b')
    assert.equal(say(1), 'Adresse courriel non valide\u00a0: a, b')
    assert.equal(say(2), 'Adresses courriel non valides\u00a0: a, b')
    setLocale('fr-CA')
    const form = {
      ...emptyCardForm('B'),
      emails: [
        { value: 'x', label: '' },
        { value: 'y', label: '' },
        { value: 'z', label: '' },
      ],
    }
    assert.deepEqual(cardErrors(form), ['Adresses courriel non valides\u00a0: x, y et z'])
    setLocale('en')
    assert.deepEqual(cardErrors(form), ['Not an email address: x, y, and z'])
  })

  it('puts the name inside the guillemets of the confirmation', () => {
    assert.equal(contactText.in('fr-CA').t('delete.confirm', { name: 'Éva' }), 'Supprimer «\u00a0Éva\u00a0»?')
    assert.equal(contactText.in('en').t('delete.confirm', { name: 'Éva' }), 'Delete Éva?')
  })
})

describe('sorting and grouping follow the language', () => {
  it('sorts accented names with their letter, not after Z', () => {
    setLocale('en')
    assert.deepEqual(order(['Zoé', 'Émile', 'Eve', 'Abel']), ['Abel', 'Émile', 'Eve', 'Zoé'])
  })

  it('orders accents the way fr-CA does, which English does not', () => {
    setLocale('en')
    assert.deepEqual(order(['côté', 'coté', 'côte', 'cote']), ['cote', 'coté', 'côte', 'côté'])
    setLocale('fr-CA')
    assert.deepEqual(order(['côté', 'coté', 'côte', 'cote']), ['cote', 'côte', 'coté', 'côté'])
  })

  it('groups É with E under a plain capital, and anything that is not a letter under #', () => {
    setLocale('fr-CA')
    const cards = ['(1) first', 'Abel', 'Émile', 'Eve', 'Zoé', 'élodie'].map(named)
    const sorted = cards.toSorted(compareCards)
    assert.deepEqual(
      groupByInitial(sorted, 'fr-CA').map(([letter, group]) => [letter, group.map(displayName)]),
      [
        ['#', ['(1) first']],
        ['A', ['Abel']],
        ['E', ['élodie', 'Émile', 'Eve']],
        ['Z', ['Zoé']],
      ],
    )
  })
})

describe('the contacts model sorts with the language on screen', () => {
  let gw: GroupwareServer
  let client: JmapClient
  before(async () => {
    gw = await startGroupware()
    client = await gw.client()
  })
  after(() => gw.close())

  it('lists the cards in the order of the language', async () => {
    const m = new ContactsModel(client)
    await m.start()
    const book = m.defaultBook()?.id as string
    const made: string[] = []
    for (const given of ['Côté', 'Coté', 'Côte', 'Cote']) made.push(await m.create({ ...emptyCardForm(book), given }))
    const names = () => m.state.cards.map(displayName)
    setLocale('en')
    await m.load()
    assert.deepEqual(names(), ['Cote', 'Coté', 'Côte', 'Côté'])
    setLocale('fr-CA')
    await m.load()
    assert.deepEqual(names(), ['Cote', 'Côte', 'Coté', 'Côté'])
    for (const id of made) await m.remove(id)
  })

  it('says a missing card and a photo that is no image in the language', async () => {
    setLocale('fr-CA')
    const m = new ContactsModel(client)
    await assert.rejects(m.card('nope'), { type: 'notFound', message: 'Ce contact n’existe plus' })
    await assert.rejects(m.uploadPhoto(new Blob(['x'], { type: 'text/plain' })), {
      message: 'Une photo doit être une image',
    })
  })
})
