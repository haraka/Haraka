import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import {
  type Card,
  cardErrors,
  cardForm,
  cardProps,
  displayName,
  emptyCardForm,
  initialsOf,
  photoOf,
  senderForm,
  sortKey,
} from '../../src/webmail/card.ts'
import { diff } from '../../src/webmail/cal/event-form.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { ContactsModel } from '../../src/webmail/state/contacts.ts'
import { type GroupwareServer, startGroupware } from './support/groupware-server.ts'

const card = (c: Partial<Card>): Card => ({ id: 'c1', addressBookIds: { B: true }, ...c })

test('names, sorting, initials and photos of cards', () => {
  const ann = card({
    name: {
      components: [
        { kind: 'given', value: 'Ann' },
        { kind: 'surname', value: 'Lee' },
      ],
    },
  })
  assert.equal(displayName(ann), 'Ann Lee')
  assert.equal(sortKey(ann), 'lee ann')
  assert.equal(initialsOf(ann), 'AL')
  assert.equal(displayName(card({ name: { full: ' Dr Who ' } })), 'Dr Who')
  assert.equal(sortKey(card({ name: { full: 'Dr Who' } })), 'dr who')
  assert.equal(displayName(card({ organizations: { o: { name: 'ACME' } } })), 'ACME')
  assert.equal(displayName(card({ emails: { e: { address: 'x@y.test' } } })), 'x@y.test')
  assert.equal(displayName(card({})), '(No name)')
  assert.equal(initialsOf(card({ name: { full: 'Cher' } })), 'C')
  assert.equal(initialsOf(card({ name: { full: '!!' } })), '?')
  assert.equal(initialsOf(card({})), '?')
  assert.equal(photoOf(card({})), null)
  assert.deepEqual(
    photoOf(
      card({ media: { m: { kind: 'photo', uri: 'data:image/png;base64,AA', blobId: 'B1', mediaType: 'image/png' } } }),
    ),
    {
      uri: 'data:image/png;base64,AA',
      blobId: 'B1',
      type: 'image/png',
    },
  )
  assert.deepEqual(photoOf(card({ media: { m: { kind: 'photo', uri: 'https://x.test/p.jpg' } } })), {
    type: 'image/jpeg',
  })
  assert.equal(photoOf(card({ media: { m: { kind: 'logo', uri: 'data:image/png;base64,AA' } } })), null)
})

test('the contact form from a card and back; unchanged forms write nothing', () => {
  const c = card({
    name: {
      full: 'Ann Lee',
      components: [
        { kind: 'given', value: 'Ann' },
        { kind: 'surname', value: 'Lee' },
      ],
    },
    emails: {
      w: { address: 'ann@work.test', contexts: { work: true } },
      h: { address: 'ann@home.test', contexts: { private: true } },
    },
    phones: {
      m: { number: '+1 555', features: { mobile: true } },
      o: { number: '+1 556', contexts: { work: true }, features: { voice: true } },
    },
    addresses: {
      a: {
        components: [
          { kind: 'number', value: '1' },
          { kind: 'name', value: 'High St' },
          { kind: 'locality', value: 'Town' },
          { kind: 'postcode', value: 'AB1' },
          { kind: 'country', value: 'UK' },
        ],
      },
      b: { full: 'Somewhere far' },
    },
    organizations: { o: { name: 'ACME' } },
    notes: { n: { note: 'met at a conference' } },
    media: {
      p: { kind: 'photo', blobId: 'B1', mediaType: 'image/png' },
      l: { kind: 'logo', uri: 'https://x.test/l.png' },
    },
  })
  const f = cardForm(c)
  assert.deepEqual(f, {
    bookId: 'B',
    given: 'Ann',
    surname: 'Lee',
    organization: 'ACME',
    emails: [
      { value: 'ann@work.test', label: 'work' },
      { value: 'ann@home.test', label: 'private' },
    ],
    phones: [
      { value: '+1 555', label: 'mobile' },
      { value: '+1 556', label: 'work' },
    ],
    addresses: [
      { street: '1 High St', locality: 'Town', region: '', postcode: 'AB1', country: 'UK' },
      { street: 'Somewhere far', locality: '', region: '', postcode: '', country: '' },
    ],
    note: 'met at a conference',
  })
  assert.deepEqual(cardErrors(f), [])
  const props = cardProps(f, c)
  assert.deepEqual(diff(c, props), {})
  const edited = cardProps(
    {
      ...f,
      surname: 'Lee-Smith',
      emails: [
        { value: 'ann@new.test', label: '' },
        { value: ' ', label: '' },
      ],
      phones: [],
      note: '',
      photo: null,
    },
    c,
  )
  assert.deepEqual(edited.name, {
    components: [
      { kind: 'given', value: 'Ann' },
      { kind: 'surname', value: 'Lee-Smith' },
    ],
    full: 'Ann Lee-Smith',
  })
  assert.deepEqual(edited.emails, { w: { address: 'ann@new.test' } })
  assert.equal(edited.phones, null)
  assert.equal(edited.notes, null)
  assert.deepEqual(edited.media, { l: { kind: 'logo', uri: 'https://x.test/l.png' } })
  const photo = cardProps({ ...f, photo: { blobId: 'B2', type: 'image/jpeg' } }, c)
  assert.deepEqual(Object.keys(photo.media as object), ['l', 'photo'])
  assert.equal(cardProps({ ...emptyCardForm('B'), given: 'X', photo: null }).media, null)
  assert.deepEqual(cardForm(card({ name: { full: 'Mary Ann Jones' } })).given, 'Mary Ann')
  assert.deepEqual(cardForm(card({ name: { full: 'Cher' } })).surname, '')
  assert.deepEqual(cardForm(card({})).bookId, 'B')
  assert.deepEqual(cardForm(card({ addressBookIds: {} })).bookId, '')
})

test('new cards, sender cards and form errors', () => {
  const p = cardProps({
    ...emptyCardForm('B'),
    organization: 'ACME',
    emails: [{ value: 'a@b.test', label: 'work' }],
    phones: [{ value: '1', label: '' }],
    addresses: [
      { street: '', locality: 'Paris', region: '', postcode: '', country: '' },
      { street: ' ', locality: '', region: '', postcode: '', country: '' },
    ],
    note: 'n',
  })
  assert.deepEqual(p, {
    addressBookIds: { B: true },
    name: null,
    organizations: { o1: { name: 'ACME' } },
    emails: { e1: { address: 'a@b.test', contexts: { work: true } } },
    phones: { p1: { number: '1', features: { voice: true } } },
    addresses: { a1: { components: [{ kind: 'locality', value: 'Paris' }] } },
    notes: { n1: { note: 'n' } },
  })
  assert.deepEqual(cardErrors(emptyCardForm('')), [
    'Enter a name, an organisation or an email address',
    'Choose an address book',
  ])
  assert.deepEqual(cardErrors({ ...emptyCardForm('B'), emails: [{ value: 'nope', label: '' }] }), [
    'Not an email address: nope',
  ])
  assert.deepEqual(senderForm('B', { name: '"Bob van Builder"', email: 'bob@x.test' }), {
    ...emptyCardForm('B'),
    given: 'Bob van',
    surname: 'Builder',
    emails: [{ value: 'bob@x.test', label: '' }],
  })
  assert.deepEqual(senderForm('B', { name: null, email: 'x@y.test' }).given, '')
})

describe('ContactsModel against the real server (JMAP Contacts on the groupware store)', () => {
  let server: GroupwareServer
  let client: JmapClient
  let m: ContactsModel
  before(async () => {
    server = await startGroupware()
    client = await server.client()
    m = new ContactsModel(client)
  })
  after(() => server?.close())
  const names = () => m.state.cards.map(displayName)

  it('starts with the default address book and no cards', async () => {
    assert.equal(m.available, true)
    await m.start()
    await m.start()
    assert.equal(m.state.status, 'ready')
    assert.equal(m.defaultBook()?.isDefault, true)
    assert.deepEqual(m.state.cards, [])
  })

  it('creates, lists by surname, searches, edits and deletes cards', async () => {
    const book = m.defaultBook()?.id as string
    const zed = await m.create({
      ...emptyCardForm(book),
      given: 'Zed',
      surname: 'Adams',
      emails: [{ value: 'zed@x.test', label: 'work' }],
    })
    await m.create({
      ...emptyCardForm(book),
      given: 'Amy',
      surname: 'Young',
      organization: 'Globex',
      note: 'likes tea',
    })
    assert.deepEqual(names(), ['Zed Adams', 'Amy Young'])
    await m.show({ search: 'globex' })
    assert.deepEqual(names(), ['Amy Young'])
    await m.show({ search: 'zed@x.test' })
    assert.deepEqual(names(), ['Zed Adams'])
    await m.show({ search: '' })
    const full = await m.card(zed)
    assert.equal(full.emails && Object.values(full.emails)[0]?.address, 'zed@x.test')
    await m.save(zed, { ...cardForm(full), given: 'Zack', phones: [{ value: '+44 1', label: 'mobile' }] })
    const saved = await m.card(zed)
    assert.equal(displayName(saved), 'Zack Adams')
    assert.deepEqual(
      Object.values(saved.phones ?? {}).map((p) => p.number),
      ['+44 1'],
    )
    await m.save(zed, cardForm(saved))
    await m.remove(zed)
    assert.deepEqual(names(), ['Amy Young'])
    await assert.rejects(m.card(zed), { type: 'notFound' })
    await assert.rejects(m.create({ ...emptyCardForm('nope'), given: 'X' }), { type: 'invalidProperties' })
  })

  it('a photo goes up as a blob and comes back with its bytes', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    await assert.rejects(m.uploadPhoto(new Blob(['x'], { type: 'text/plain' })), { type: 'invalidProperties' })
    const photo = await m.uploadPhoto(new Blob([png], { type: 'image/png' }))
    const id = await m.create({ ...emptyCardForm(m.defaultBook()?.id as string), given: 'Pic', photo })
    const p = photoOf(await m.card(id))
    assert.match(p?.uri ?? '', /^data:image\/png;base64,/)
    await m.save(id, { ...cardForm(await m.card(id)), photo: null })
    assert.equal(photoOf(await m.card(id)), null)
    await m.remove(id)
  })

  it('adds a message sender once', async () => {
    const fresh = new ContactsModel(client)
    const a = await fresh.addSender({ name: 'Bob Builder', email: 'bob@x.test' })
    assert.equal(a.created, true)
    const b = await fresh.addSender({ name: 'Bob', email: 'bob@x.test' })
    assert.deepEqual(b, { id: a.id, created: false })
    assert.equal(displayName(await fresh.card(a.id)), 'Bob Builder')
    await fresh.remove(a.id)
  })

  it('VIPs: the VIP keyword on a card (CATEGORIES in vCard), its addresses listed, the VIPs view', async () => {
    const book = m.defaultBook()?.id as string
    const id = await m.create({ ...emptyCardForm(book), given: 'Vera', emails: [{ value: 'Vera@X.test', label: '' }] })
    assert.deepEqual(await m.vipAddresses(), [])
    await m.setVip(id, true)
    assert.equal((await m.card(id)).keywords?.VIP, true)
    assert.deepEqual(await m.vipAddresses(), ['vera@x.test'])
    await m.show({ vip: true })
    assert.deepEqual(names(), ['Vera'])
    await m.show({ vip: false })
    await m.setVip(id, false)
    assert.deepEqual(await m.vipAddresses(), [])
    await m.remove(id)
  })

  it('address books: create, filter, rename, delete with their cards; pushes reload', async () => {
    const work = await m.createBook('Work')
    await m.create({ ...emptyCardForm(work), given: 'Wendy', surname: 'Work' })
    await m.show({ bookId: work })
    assert.deepEqual(names(), ['Wendy Work'])
    await m.show({ bookId: m.defaultBook()?.id as string })
    assert.deepEqual(names(), ['Amy Young'])
    await m.show({ bookId: work, search: 'wendy' })
    assert.deepEqual(names(), ['Wendy Work'])
    await m.show({ search: '' })
    await m.renameBook(work, 'Office')
    assert.ok(m.state.books.some((b) => b.name === 'Office'))
    await assert.rejects(m.renameBook(work, ''), { type: 'invalidProperties' })
    await assert.rejects(m.destroyBook(m.defaultBook()?.id as string), { type: 'forbidden' })
    await m.destroyBook(work)
    assert.equal(m.state.bookId, null)
    assert.deepEqual(names(), ['Amy Young'])
    assert.equal(m.state.books.length, 1)
    const other = await server.client()
    await other.call('ContactCard/set', {
      create: {
        x: {
          '@type': 'Card',
          version: '2.0',
          addressBookIds: { [m.defaultBook()?.id as string]: true },
          name: { full: 'Pushed Person' },
        },
      },
    })
    await m.applyChange({ '@type': 'StateChange', changed: { other: { ContactCard: 'g1' } } })
    assert.deepEqual(names(), ['Amy Young'])
    await m.applyChange({ '@type': 'StateChange', changed: { [client.accountId]: { AddressBook: 'g1' } } })
    assert.deepEqual(names(), ['Pushed Person', 'Amy Young'])
    const idle = new ContactsModel(client)
    await idle.applyChange({ '@type': 'StateChange', changed: { [client.accountId]: { ContactCard: 'g1' } } })
    assert.deepEqual(idle.state.cards, [])
  })
})
