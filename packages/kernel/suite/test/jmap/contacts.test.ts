import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { terms } from '../../src/jmap/contacts.ts'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const C = [...USING, 'urn:ietf:params:jmap:contacts']

const person = (given: string, surname: string, email: string, extra: Json = {}) => ({
  name: {
    components: [
      { kind: 'given', value: given },
      { kind: 'surname', value: surname },
    ],
    isOrdered: true,
  },
  emails: { e1: { address: email, label: 'work' } },
  ...extra,
})

describe('JMAP Contacts (RFC 9610) with JSContact cards (RFC 9553)', () => {
  let h: Harness
  let personal: string
  const call = (calls: unknown[][]) => h.call(calls, { using: C })
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('advertises the capability and seeds a default address book', async () => {
    const s = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.deepEqual(s.accounts[A].accountCapabilities['urn:ietf:params:jmap:contacts'], {
      maxAddressBooksPerCard: 1,
      mayCreateAddressBook: true,
    })
    assert.equal(s.primaryAccounts['urn:ietf:params:jmap:contacts'], A)
    const got = only(await call([['AddressBook/get', { accountId: A }, 'b']]))
    assert.equal(got.list.length, 1)
    assert.equal(got.list[0].name, 'Contacts')
    assert.equal(got.list[0].isDefault, true)
    assert.deepEqual(got.list[0].myRights, { mayRead: true, mayWrite: true, mayShare: true, mayDelete: true })
    personal = got.list[0].id
  })

  it('creates, updates and refuses address books; moves the default', async () => {
    const r = only(
      await call([
        [
          'AddressBook/set',
          {
            accountId: A,
            create: {
              work: { name: 'Work', sortOrder: 2 },
              bad: { name: '' },
              shared: { name: 'S', shareWith: { p: { mayRead: true } } },
              ro: { name: 'R', isDefault: true },
            },
            update: { [personal]: { description: 'mine' }, nope: { name: 'x' } },
            onSuccessSetIsDefault: '#work',
          },
          's',
        ],
      ]),
    )
    assert.equal(r.notCreated.bad.type, 'invalidProperties')
    assert.equal(r.notCreated.shared.type, 'invalidProperties')
    assert.equal(r.notCreated.ro.type, 'invalidProperties')
    assert.equal(r.notUpdated.nope.type, 'notFound')
    // a failed create in the same call leaves the default where it was (RFC 9610 §2.3)
    assert.equal(r.created.work.isDefault, false)
    const work = r.created.work.id
    const d = only(await call([['AddressBook/set', { accountId: A, onSuccessSetIsDefault: work }, 's']]))
    assert.deepEqual(d.updated, { [work]: { isDefault: true }, [personal]: { isDefault: false } })
    const back = only(
      await call([
        [
          'AddressBook/set',
          { accountId: A, update: { [work]: { isDefault: false } }, onSuccessSetIsDefault: personal },
          's',
        ],
      ]),
    )
    assert.equal(back.notUpdated[work].type, 'invalidProperties')
    assert.equal(back.updated, null)
    const again = only(await call([['AddressBook/set', { accountId: A, onSuccessSetIsDefault: personal }, 's']]))
    assert.equal(again.updated[personal].isDefault, true)
  })

  it('creates cards, assigns uids and timestamps, and finds them by every condition', async () => {
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']])).list as Json[]
    const work = books.find((b) => b.name === 'Work').id
    const r = only(
      await call([
        [
          'ContactCard/set',
          {
            accountId: A,
            create: {
              joe: {
                addressBookIds: { [personal]: true },
                ...person('Joe', 'Bloggs', 'joe.bloggs@example.com', {
                  nicknames: { n: { name: 'JB' } },
                  organizations: { o: { name: 'Acme Corp' } },
                  phones: { p: { number: '+44 20 7946 0000' } },
                  onlineServices: { s: { service: 'Mastodon', user: '@joe@example.social' } },
                  addresses: { a: { components: [{ kind: 'locality', value: 'London' }] } },
                  notes: { x: { note: 'met at "the conference"' } },
                }),
              },
              ann: {
                addressBookIds: { [work]: true },
                ...person('Ann', 'Avery', 'ann@work.example'),
                uid: 'urn:uuid:ann',
              },
              team: {
                addressBookIds: { [work]: true },
                kind: 'group',
                name: { full: 'Team' },
                members: { 'urn:uuid:ann': true },
              },
              dup: { addressBookIds: { [work]: true }, uid: 'urn:uuid:ann' },
              nobook: { name: { full: 'x' } },
              badbook: { addressBookIds: { nope: true } },
              badkind: { addressBookIds: { [work]: true }, kind: 'robot' },
              badmail: { addressBookIds: { [work]: true }, emails: { e: { label: 'no address' } } },
              badtype: { addressBookIds: { [work]: true }, '@type': 'Group' },
            },
          },
          's',
        ],
      ]),
    )
    assert.match(r.created.joe.uid, /^urn:uuid:/)
    assert.ok(r.created.joe.created && r.created.joe.updated)
    assert.equal(r.notCreated.dup.type, 'alreadyExists')
    for (const k of ['nobook', 'badbook', 'badkind', 'badmail', 'badtype'])
      assert.equal(r.notCreated[k].type, 'invalidProperties', k)
    const ids = (filter: Json) => call([['ContactCard/query', { accountId: A, filter }, 'q']]).then((x) => only(x).ids)
    const joe = r.created.joe.id
    const ann = r.created.ann.id
    const team = r.created.team.id
    assert.deepEqual(await ids({ email: 'bloggs' }), [joe])
    assert.deepEqual(await ids({ name: 'joe bloggs' }), [joe])
    assert.deepEqual(await ids({ 'name/given': 'ann' }), [ann])
    assert.deepEqual(await ids({ 'name/surname': 'bloggs' }), [joe])
    assert.deepEqual(await ids({ nickname: 'jb' }), [joe])
    assert.deepEqual(await ids({ organization: 'acme' }), [joe])
    assert.deepEqual(await ids({ phone: '7946' }), [joe])
    assert.deepEqual(await ids({ onlineService: 'mastodon' }), [joe])
    assert.deepEqual(await ids({ address: 'london' }), [joe])
    assert.deepEqual(await ids({ note: '"the conference"' }), [joe])
    assert.deepEqual(await ids({ text: 'acme london' }), [joe])
    assert.deepEqual(await ids({ inAddressBook: work, kind: 'group' }), [team])
    assert.deepEqual(await ids({ hasMember: 'urn:uuid:ann' }), [team])
    assert.deepEqual(await ids({ uid: 'urn:uuid:ann' }), [ann])
    assert.deepEqual(
      (await ids({ operator: 'NOT', conditions: [{ kind: 'group' }] })).toSorted(),
      [joe, ann].toSorted(),
    )
    assert.deepEqual(
      (await ids({ operator: 'OR', conditions: [{ uid: 'urn:uuid:ann' }, { nickname: 'jb' }] })).length,
      2,
    )
    assert.deepEqual(await ids({ operator: 'AND', conditions: [{ kind: 'individual' }, { email: 'work.example' }] }), [
      ann,
    ])
    assert.deepEqual(await ids({ createdBefore: '2000-01-01T00:00:00Z' }), [])
    assert.equal((await ids({ createdAfter: '2000-01-01T00:00:00Z', updatedAfter: '2000-01-01T00:00:00Z' })).length, 3)
    assert.deepEqual(await ids({ updatedBefore: '2000-01-01T00:00:00Z' }), [])
    const sorted = only(
      await call([
        [
          'ContactCard/query',
          { accountId: A, filter: { kind: 'individual' }, sort: [{ property: 'name/surname' }], calculateTotal: true },
          'q',
        ],
      ]),
    )
    assert.deepEqual([sorted.ids, sorted.total], [[ann, joe], 2])
    const page = only(
      await call([
        [
          'ContactCard/query',
          {
            accountId: A,
            anchor: ann,
            anchorOffset: 0,
            limit: 1,
            sort: [{ property: 'name/given', isAscending: false }],
          },
          'q',
        ],
      ]),
    )
    assert.deepEqual(page.ids, [ann])
    const last = only(
      await call([
        [
          'ContactCard/query',
          { accountId: A, position: -1, sort: [{ property: 'created' }, { property: 'name/surname2' }] },
          'q',
        ],
      ]),
    )
    assert.equal(last.ids.length, 1)
    const errs = await call([
      ['ContactCard/query', { accountId: A, filter: { colour: 'red' } }, 'a'],
      ['ContactCard/query', { accountId: A, filter: { operator: 'XOR', conditions: [] } }, 'b'],
      ['ContactCard/query', { accountId: A, filter: { operator: 'AND', conditions: 'x' } }, 'c'],
      ['ContactCard/query', { accountId: A, filter: { uid: 3 } }, 'd'],
      ['ContactCard/query', { accountId: A, sort: [{ property: 'colour' }] }, 'e'],
      ['ContactCard/query', { accountId: A, sort: 'x' }, 'f'],
      ['ContactCard/query', { accountId: A, anchor: 'nope' }, 'g'],
    ])
    assert.deepEqual(
      errs.map((e) => e[1].type),
      [
        'unsupportedFilter',
        'unsupportedFilter',
        'invalidArguments',
        'invalidArguments',
        'unsupportedSort',
        'invalidArguments',
        'anchorNotFound',
      ],
    )
  })

  it('gets, patches, follows changes and query changes, and destroys cards', async () => {
    const all = only(await call([['ContactCard/get', { accountId: A }, 'g']]))
    assert.equal(all.list.length, 3)
    const joe = all.list.find((c: Json) => c.name?.components?.[0]?.value === 'Joe')
    assert.equal(joe['@type'], 'Card')
    assert.equal(joe.version, '2.0')
    const picked = only(
      await call([['ContactCard/get', { accountId: A, ids: [joe.id, 'nope'], properties: ['uid'] }, 'g']]),
    )
    assert.deepEqual(picked.list, [{ id: joe.id, uid: joe.uid }])
    assert.deepEqual(picked.notFound, ['nope'])
    const q0 = only(
      await call([['ContactCard/query', { accountId: A, filter: { kind: 'individual' } }, 'q']]),
    ).queryState
    const u = only(
      await call([
        [
          'ContactCard/set',
          {
            accountId: A,
            update: {
              [joe.id]: { 'emails/e2': { address: 'joe@home.example' }, 'nicknames/n': null },
              nope: {},
            },
          },
          'u',
        ],
      ]),
    )
    assert.ok(u.updated[joe.id].updated)
    assert.equal(u.notUpdated.nope.type, 'notFound')
    const bad = only(
      await call([
        [
          'ContactCard/set',
          { accountId: A, update: { [joe.id]: { uid: 'other' } }, create: { x: { id: 'mine', addressBookIds: {} } } },
          'u',
        ],
      ]),
    )
    assert.equal(bad.notUpdated[joe.id].type, 'invalidProperties')
    assert.equal(bad.notCreated.x.type, 'invalidProperties')
    const ch = only(await call([['ContactCard/changes', { accountId: A, sinceState: all.state }, 'c']]))
    assert.deepEqual(ch.updated, [joe.id])
    const qc = only(
      await call([
        [
          'ContactCard/queryChanges',
          { accountId: A, sinceQueryState: q0, filter: { kind: 'individual' }, calculateTotal: true },
          'q',
        ],
      ]),
    )
    assert.deepEqual(qc.removed, [joe.id])
    assert.deepEqual(
      qc.added.map((a: Json) => a.id),
      [joe.id],
    )
    assert.equal(qc.total, 2)
    const [tooMany, badState] = await call([
      ['ContactCard/queryChanges', { accountId: A, sinceQueryState: q0, maxChanges: 1 }, 'a'],
      ['ContactCard/queryChanges', { accountId: A, sinceQueryState: 'x' }, 'b'],
    ])
    assert.equal(tooMany[1].type, 'tooManyChanges')
    assert.equal(badState[1].type, 'cannotCalculateChanges')
    const d = only(await call([['ContactCard/set', { accountId: A, destroy: [joe.id, 'nope'] }, 'd']]))
    assert.deepEqual(d.destroyed, [joe.id])
    assert.equal(d.notDestroyed.nope.type, 'notFound')
  })

  it('destroys address books with or without their cards', async () => {
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']]))
    const work = books.list.find((b: Json) => b.name === 'Work').id
    const refused = only(await call([['AddressBook/set', { accountId: A, destroy: [work, personal, 'nope'] }, 'd']]))
    assert.equal(refused.notDestroyed[work].type, 'addressBookHasContents')
    assert.equal(refused.notDestroyed[personal].type, 'forbidden')
    assert.equal(refused.notDestroyed.nope.type, 'notFound')
    const gone = only(
      await call([['AddressBook/set', { accountId: A, destroy: [work], onDestroyRemoveContents: true }, 'd']]),
    )
    assert.deepEqual(gone.destroyed, [work])
    const cards = only(await call([['ContactCard/get', { accountId: A }, 'g']]))
    assert.deepEqual(cards.list, [])
    const ch = only(await call([['AddressBook/changes', { accountId: A, sinceState: books.state }, 'c']]))
    assert.deepEqual(ch.destroyed, [work])
  })

  it('checks photo blobs and copies', async () => {
    const up = (await (
      await h.fetch(`/jmap/upload/${A}/`, {
        method: 'POST',
        body: 'not a png',
        headers: { 'content-type': 'text/plain' },
      })
    ).json()) as Json
    const img = (await (
      await h.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: 'png', headers: { 'content-type': 'image/png' } })
    ).json()) as Json
    const r = only(
      await call([
        [
          'ContactCard/set',
          {
            accountId: A,
            create: {
              text: { addressBookIds: { [personal]: true }, media: { m: { kind: 'photo', blobId: up.blobId } } },
              none: { addressBookIds: { [personal]: true }, media: { m: { kind: 'photo', blobId: 'nope' } } },
              ok: {
                addressBookIds: { [personal]: true },
                media: {
                  m: { kind: 'photo', blobId: img.blobId, mediaType: 'image/png' },
                  l: { kind: 'logo', uri: 'https://x' },
                },
              },
            },
          },
          's',
        ],
      ]),
    )
    assert.equal(r.notCreated.text.type, 'invalidProperties')
    assert.equal(r.notCreated.none.type, 'blobNotFound')
    assert.ok(r.created.ok.id)
    const [same, other] = await call([
      ['ContactCard/copy', { accountId: A, fromAccountId: A, create: {} }, 'a'],
      ['ContactCard/copy', { accountId: A, fromAccountId: 'acc-bob', create: {} }, 'b'],
    ])
    assert.equal(same[1].type, 'invalidArguments')
    assert.equal(other[1].type, 'fromAccountNotFound')
    const big = await h.call([['ContactCard/get', { accountId: A, ids: Array(501).fill('x') }, 'g']], { using: C })
    assert.equal(big[0][1].type, 'requestTooLarge')
  })

  it('autosaves the recipients of sent mail once', async () => {
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    const drafts = boxes.find((b) => b.role === 'drafts').id
    const ident = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0]
    const send = () =>
      call([
        [
          'Email/set',
          {
            accountId: A,
            create: {
              d: {
                mailboxIds: { [drafts]: true },
                from: [{ email: 'alice@example.com' }],
                to: [{ name: 'Dora Explorer', email: 'Dora@Remote.example' }, { email: 'dora@remote.example' }],
                cc: [{ email: 'plain@remote.example' }],
                subject: 'hi',
                textBody: [{ partId: 't' }],
                bodyValues: { t: { value: 'x' } },
              },
            },
          },
          'e',
        ],
        ['EmailSubmission/set', { accountId: A, create: { s: { identityId: ident.id, emailId: '#d' } } }, 's'],
      ])
    await send()
    await send()
    const books = only(await call([['AddressBook/get', { accountId: A }, 'b']])).list as Json[]
    const auto = books.find((b) => b.name === 'Autosaved')
    assert.equal(auto.isDefault, false)
    const cards = only(
      await call([
        ['ContactCard/query', { accountId: A, filter: { inAddressBook: auto.id } }, 'q'],
        ['ContactCard/get', { accountId: A, '#ids': { resultOf: 'q', name: 'ContactCard/query', path: '/ids' } }, 'g'],
      ]),
      'ContactCard/get',
    ).list as Json[]
    assert.deepEqual(cards.map((c) => [c.emails.e1.address, c.name?.full || null]).toSorted(), [
      ['dora@remote.example', 'Dora Explorer'],
      ['plain@remote.example', null],
    ])
  })

  it('splits search terms like RFC 9610 §3.3.1', () => {
    assert.deepEqual(terms(`Joe "big \\"bus\\"" 'it\\'s' `), ['joe', 'big "bus"', "it's"])
  })
})
