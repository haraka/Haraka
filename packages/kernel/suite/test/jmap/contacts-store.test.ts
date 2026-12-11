import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { createLogger } from 'haraka/core'
import { type CollectionId, groupwareParser, indexWindow } from '#groupware'
import { JmapAccount, METADATA_ROOT } from '../../src/jmap/account.ts'
import { Groupware } from '../../src/jmap/calendars/gw.ts'
import { migrateMetadataContacts } from '../../src/jmap/contacts.ts'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const C = [...USING, 'urn:ietf:params:jmap:contacts']
const DAV = { via: 'carddav', session: null, principal: null } as const
const enc = (s: string) => new Uint8Array(Buffer.from(s.replace(/\n/g, '\r\n')))
const vcard = (uid: string, fn: string, email: string) =>
  enc(`BEGIN:VCARD\nVERSION:3.0\nUID:${uid}\nFN:${fn}\nN:${fn};;;;\nEMAIL;TYPE=INTERNET:${email}\nEND:VCARD\n`)

const meta = (type: string, o: Record<string, unknown>) => ({
  name: `${METADATA_ROOT}/${type}/${o.id}`,
  value: new Uint8Array(Buffer.from(JSON.stringify({ createdAt: 1, updatedAt: 1, at: Date.now(), ...o }))),
})

/** What the metadata-backed contacts of earlier versions wrote: a default book, another book, a card in it and a tombstone. */
const legacy = [
  meta('addressbook', { id: 'bold', name: 'Personal', description: 'mine', sortOrder: 0, isDefault: true }),
  meta('addressbook', {
    id: 'bwork',
    name: 'Work',
    description: null,
    sortOrder: 3,
    isDefault: false,
    isSubscribed: false,
  }),
  meta('addressbook', { id: 'bgone', destroyed: true }),
  meta('contactcard', {
    id: 'cjoe',
    '@type': 'Card',
    version: '1.0',
    uid: 'urn:uuid:joe',
    name: { full: 'Joe Legacy' },
    emails: { e1: { address: 'joe@legacy.example' } },
    addressBookIds: { bwork: true },
  }),
  meta('contactcard', { id: 'cann', uid: 'urn:uuid:ann', name: { full: 'Ann' }, addressBookIds: { nope: true } }),
  meta('contactcard', { id: 'cgone', destroyed: true }),
]

describe('JMAP Contacts on the groupware store', () => {
  let h: Harness
  const call = (calls: unknown[][]) => h.call(calls, { using: C })
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('moves metadata cards into the store on first open, and only once', async () => {
    const store = await h.account()
    await store.setMetadata(null, legacy)
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']])).list as Json[]
    const byName = Object.fromEntries(books.map((b) => [b.name, b]))
    assert.deepEqual(Object.keys(byName).toSorted(), ['Personal', 'Work'])
    assert.equal(byName.Personal.isDefault, true)
    assert.equal(byName.Personal.description, 'mine')
    assert.deepEqual([byName.Work.sortOrder, byName.Work.isSubscribed], [3, false])
    const cards = only(await call([['ContactCard/get', { accountId: A }, 'g']])).list as Json[]
    const joe = cards.find((c) => c.uid === 'urn:uuid:joe')
    assert.deepEqual(joe.addressBookIds, { [byName.Work.id]: true })
    assert.equal(joe.version, '2.0')
    assert.equal(joe.emails.e1.address, 'joe@legacy.example')
    // a card whose book is gone lands in the default book
    assert.deepEqual(cards.find((c) => c.uid === 'urn:uuid:ann').addressBookIds, { [byName.Personal.id]: true })
    assert.equal(cards.length, 2)
    const left = await store.getMetadata(null, [`${METADATA_ROOT}/addressbook`, `${METADATA_ROOT}/contactcard`], {
      depth: 1,
    })
    assert.deepEqual(
      left.filter((e) => e.value !== null && !e.name.endsWith('addressbook') && !e.name.endsWith('contactcard')),
      [],
    )

    // a run cut short before the metadata was removed repeats without duplicates
    const gw = new Groupware({
      service: h.groupware,
      parser: groupwareParser,
      log: createLogger({ sinks: [] }, { scope: 'boot' }),
    })
    const account = new JmapAccount(store, ALICE)
    const gstore = await h.groupware.open(A)
    for (let i = 0; i < 2; i++) {
      await store.setMetadata(null, legacy)
      assert.equal(await migrateMetadataContacts(account, gstore, gw), 2)
    }
    assert.equal(await migrateMetadataContacts(account, gstore, gw), 0)
    const again = only(await call([['ContactCard/get', { accountId: A }, 'g']])).list as Json[]
    assert.equal(again.length, 2)
    assert.equal(only(await call([['AddressBook/get', { accountId: A }, 'b']])).list.length, 2)
  })

  it('writes vCard 4.0 that CardDAV clients read, and sees their writes', async () => {
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']]))
    const personal = books.list.find((b: Json) => b.isDefault).id as CollectionId
    const made = only(
      await call([
        [
          'ContactCard/set',
          {
            accountId: A,
            create: {
              k: {
                addressBookIds: { [personal]: true },
                name: { full: 'Zoe Zed' },
                emails: { e: { address: 'zoe@z.example' } },
              },
            },
          },
          's',
        ],
      ]),
    ).created.k
    const store = await h.groupware.open(A)
    const [stored] = await store.getById([made.id], { data: true })
    const text = Buffer.from(stored?.data as Uint8Array).toString()
    assert.match(text, /^BEGIN:VCARD\r\nVERSION:4\.0\r\n/)
    assert.match(text, /\r\nFN:Zoe Zed\r\n/)
    assert.match(text, /\r\nEMAIL[^:]*:zoe@z\.example\r\n/)

    // a CardDAV PUT of a vCard 3.0 card
    const bytes = vcard('dav-1', 'Dav Person', 'dav@d.example')
    const parsed = groupwareParser.parseObject('addressbook', bytes, 'dav-1.vcf', { window: indexWindow(Date.now()) })
    await store.put(personal, 'dav-1.vcf', bytes, parsed, {
      precondition: { type: 'absent' },
      contentType: 'text/vcard',
      origin: DAV,
    })
    const ch = only(await call([['ContactCard/changes', { accountId: A, sinceState: books.state }, 'c']]))
    assert.equal(ch.created.length, 2)
    const q = only(await call([['ContactCard/query', { accountId: A, filter: { email: 'dav@d.example' } }, 'q']]))
    assert.equal(q.ids.length, 1)
    const dav = only(await call([['ContactCard/get', { accountId: A, ids: q.ids }, 'g']])).list[0]
    assert.equal(dav.name.full, 'Dav Person')
    // RFC 9610 §3: one uid per account, even when CardDAV would allow it in another book
    const dup = only(
      await call([
        [
          'ContactCard/set',
          { accountId: A, create: { d: { addressBookIds: { [personal]: true }, uid: 'dav-1' } } },
          's',
        ],
      ]),
    )
    assert.equal(dup.notCreated.d.type, 'alreadyExists')
    assert.equal(dup.notCreated.d.existingId, dav.id)
  })

  it('moves a card between address books and keeps its id', async () => {
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']])).list as Json[]
    const work = books.find((b) => b.name === 'Work').id
    const q = only(await call([['ContactCard/query', { accountId: A, filter: { email: 'dav@d.example' } }, 'q']]))
    const id = q.ids[0]
    const u = only(
      await call([
        [
          'ContactCard/set',
          {
            accountId: A,
            update: { [id]: { addressBookIds: { [work]: true }, 'name/full': 'Moved Person' } },
          },
          's',
        ],
      ]),
    )
    assert.ok(u.updated[id])
    const got = only(await call([['ContactCard/get', { accountId: A, ids: [id] }, 'g']])).list[0]
    assert.deepEqual([got.addressBookIds, got.name.full], [{ [work]: true }, 'Moved Person'])
    // ordered name components with a separator survive the vCard (RFC 9555 JSCOMPS)
    const name = {
      components: [
        { kind: 'given', value: 'Sam' },
        { kind: 'separator', value: '-' },
        { kind: 'surname', value: 'Ord' },
      ],
      isOrdered: true,
      defaultSeparator: ' ',
    }
    const ord = only(
      await call([
        ['ContactCard/set', { accountId: A, create: { o: { addressBookIds: { [work]: true }, name } } }, 's'],
      ]),
    ).created.o.id
    const back = only(await call([['ContactCard/get', { accountId: A, ids: [ord], properties: ['name'] }, 'g']]))
    assert.equal(back.list[0].name.defaultSeparator, ' ')
    assert.deepEqual(
      back.list[0].name.components.map((c: Json) => c.value),
      ['Sam', '-', 'Ord'],
    )
    const two = only(
      await call([
        ['ContactCard/set', { accountId: A, update: { [id]: { addressBookIds: { [work]: true, x: true } } } }, 's'],
      ]),
    )
    assert.equal(two.notUpdated[id].type, 'invalidProperties')
  })

  it('pushes AddressBook and ContactCard state changes from store beacons', async () => {
    const res = await h.fetch('/jmap/eventsource?types=ContactCard,AddressBook&closeafter=no&ping=0')
    const got: Json[] = []
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    let buf = ''
    let ready = false
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buf += new TextDecoder().decode(value)
        ready = true
        for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
          const data = /^data: (.*)$/m.exec(buf.slice(0, at))?.[1]
          buf = buf.slice(at + 2)
          if (data) got.push(JSON.parse(data))
        }
      }
    })()
    await waitFor(() => ready, 'the push stream')
    const store = await h.groupware.open(A)
    const [book] = await store.collections('addressbook')
    const bytes = vcard('push-1', 'Pushed', 'push@p.example')
    await store.put(
      (book as { id: CollectionId }).id,
      'push-1.vcf',
      bytes,
      groupwareParser.parseObject('addressbook', bytes, 'push-1.vcf', { window: indexWindow(Date.now()) }),
      { precondition: { type: 'absent' }, contentType: 'text/vcard', origin: DAV },
    )
    const change = await waitFor(() => got.find((g) => g['@type'] === 'StateChange'), 'a StateChange')
    const states = change.changed[A]
    assert.deepEqual(Object.keys(states).toSorted(), ['AddressBook', 'ContactCard'])
    const now = only(await call([['ContactCard/get', { accountId: A, ids: [] }, 'g']])).state
    assert.equal(states.ContactCard, now)
    await reader.cancel()
    await pump
  })
})

describe('JMAP Contacts without a groupware service', () => {
  it('is not offered', async () => {
    const h = await harness({ server: { groupware: undefined } })
    try {
      const s = (await (await h.fetch('/jmap/session')).json()) as Json
      assert.equal(s.capabilities['urn:ietf:params:jmap:contacts'], undefined)
      assert.equal(s.primaryAccounts['urn:ietf:params:jmap:contacts'], undefined)
      const r = await h.call([['Core/echo', {}, 'e']], { using: C }).catch((e) => String(e))
      assert.match(String(r), /unknownCapability/)
    } finally {
      await h.close()
    }
  })
})
