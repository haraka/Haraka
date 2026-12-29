import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setLocale } from 'haraka/i18n'
import { collectContacts, complete, currentToken, mergeCards, suggest } from '../../src/webmail/contacts.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'

const mail = (from: string, to: string[], cc: string[] = []): Email =>
  ({
    from: [{ name: from.split('@')[0] === 'me' ? 'Me' : from.toUpperCase(), email: from }],
    to: to.map((e) => ({ name: null, email: e })),
    cc: cc.map((e) => ({ name: e === 'x@y.org' ? 'Xavier Young' : null, email: e })),
  }) as unknown as Email

test('collectContacts weights people written to above people who wrote', () => {
  const own = new Set(['me@ex.org'])
  const contacts = collectContacts(
    [
      mail('ann@ex.org', ['me@ex.org']),
      mail('me@ex.org', ['bob@ex.org'], ['x@y.org']),
      mail('ANN@ex.org', ['me@ex.org']),
      mail('me@ex.org', ['', 'x@y.org']),
    ],
    own,
  )
  const by = Object.fromEntries(contacts.map((c) => [c.email.toLowerCase(), c]))
  assert.equal(by['ann@ex.org']?.score, 2)
  assert.equal(by['bob@ex.org']?.score, 3)
  assert.equal(by['x@y.org']?.score, 6)
  assert.equal(by['x@y.org']?.name, 'Xavier Young')
  assert.equal(by['me@ex.org'], undefined)
  assert.deepEqual(
    collectContacts([{ from: null } as unknown as Email, { from: [], to: null } as unknown as Email], own),
    [],
  )
})

test('suggest matches an address in either form of its domain', () => {
  const c = [
    { name: 'Maria Weber', email: 'maria@xn--bcher-kva.example', score: 1 },
    { name: 'Moritz Fischer', email: 'moritz@bücher.example', score: 1 },
  ]
  assert.deepEqual(
    suggest(c, 'maria@bücher.example').map((x) => x.email),
    ['maria@xn--bcher-kva.example'],
  )
  assert.deepEqual(
    suggest(c, 'MORITZ@xn--bcher-kva.example').map((x) => x.email),
    ['moritz@bücher.example'],
  )
  assert.deepEqual(
    suggest(c, 'bücher').map((x) => x.email),
    ['maria@xn--bcher-kva.example', 'moritz@bücher.example'],
  )
})

test('suggest matches name words, address and domain; best first', () => {
  const c = [
    { name: 'Ann Lee', email: 'ann@ex.org', score: 1 },
    { name: null, email: 'annex@corp.example', score: 5 },
    { name: 'Bob Annis', email: 'bob@ex.org', score: 2 },
    { name: 'Zed', email: 'z@ann.example', score: 1 },
  ]
  assert.deepEqual(
    suggest(c, 'ann').map((x) => x.email),
    ['annex@corp.example', 'bob@ex.org', 'ann@ex.org', 'z@ann.example'],
  )
  assert.deepEqual(
    suggest(c, 'lee').map((x) => x.email),
    ['ann@ex.org'],
  )
  assert.deepEqual(suggest(c, ' '), [])
  assert.deepEqual(
    suggest(c, 'ann', 1).map((x) => x.email),
    ['annex@corp.example'],
  )
  assert.deepEqual(
    suggest(c, 'ann l').map((x) => x.email),
    ['ann@ex.org'],
  )
})

test('currentToken and complete respect quotes and brackets', () => {
  assert.deepEqual(currentToken('a@b.c, "Lee, Ann" <ann@x>, bo'), { start: 27, text: 'bo' })
  assert.deepEqual(currentToken('bo'), { start: 0, text: 'bo' })
  assert.deepEqual(currentToken('x <a,b'), { start: 0, text: 'x <a,b' })
  assert.equal(complete('a@b.c, bo', 'Bob <bob@x>'), 'a@b.c, Bob <bob@x>, ')
  assert.equal(complete('bo', 'bob@x'), 'bob@x, ')
})

test('mergeCards adds address-book entries and the card name wins', () => {
  const merged = mergeCards(
    [{ name: 'Ann (header)', email: 'Ann@ex.org', score: 1 }],
    [
      { name: { full: 'Ann Lee' }, emails: { a: { address: 'ann@ex.org' } } },
      {
        name: {
          components: [
            { kind: 'given', value: 'Bo' },
            { kind: 'surname', value: 'Ng' },
            { kind: 'title', value: 'Dr' },
          ],
        },
        emails: { a: { address: 'bo@ex.org' }, b: {} },
      },
      { emails: { a: { address: 'nameless@ex.org' } } },
      {},
    ],
  )
  assert.deepEqual(merged, [
    { name: 'Ann Lee', email: 'Ann@ex.org', score: 3 },
    { name: 'Bo Ng', email: 'bo@ex.org', score: 2 },
    { name: null, email: 'nameless@ex.org', score: 2 },
  ])
})

test('suggest breaks a tie by the address order of the app language', (t) => {
  t.after(() => setLocale('en'))
  const c = [
    { name: null, email: 'coté@ex.org', score: 1 },
    { name: null, email: 'côte@ex.org', score: 1 },
  ]
  setLocale('en')
  assert.deepEqual(
    suggest(c, 'c').map((x) => x.email),
    ['coté@ex.org', 'côte@ex.org'],
  )
  setLocale('fr-CA')
  assert.deepEqual(
    suggest(c, 'c').map((x) => x.email),
    ['côte@ex.org', 'coté@ex.org'],
  )
})
