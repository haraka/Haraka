import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseRecent, RECENT_MAX, rank, recentOf, remember } from '../../src/webmail/palette.ts'

const item = (id: string, title: string, keywords?: string) => ({ id, title, ...(keywords ? { keywords } : {}) })
const titles = (items: readonly { title: string }[]) => items.map((i) => i.title)

const LIST = [
  item('compose', 'Compose'),
  item('search', 'Search mail'),
  item('inbox', 'Go to Inbox'),
  item('sent', 'Go to Sent'),
  item('settings', 'Open settings'),
  item('set-appearance', 'Settings: Appearance'),
  item('theme-dark', 'Theme: Dark'),
  item('signout', 'Sign out', 'logout log off'),
]

describe('ranking commands by a query', () => {
  it('keeps the registered order for an empty query', () => {
    assert.deepEqual(titles(rank(LIST, '')), titles(LIST))
    assert.deepEqual(titles(rank(LIST, '   ')), titles(LIST))
  })

  it('puts a title that starts with the query before one that only has a word starting with it', () => {
    assert.deepEqual(titles(rank(LIST, 'set')).slice(0, 2), ['Settings: Appearance', 'Open settings'])
    assert.equal(rank(LIST, 'set').length, 2)
  })

  it('puts the earlier match first among matches of the same kind', () => {
    const list = [item('a', 'Settings: Keyboard shortcuts'), item('b', 'Show keyboard shortcuts')]
    assert.deepEqual(titles(rank(list, 'keyboard shortcuts')), [
      'Show keyboard shortcuts',
      'Settings: Keyboard shortcuts',
    ])
  })

  it('puts a word start before a match inside a word', () => {
    const list = [item('a', 'Resend'), item('b', 'Send later')]
    assert.deepEqual(titles(rank(list, 'send')), ['Send later', 'Resend'])
  })

  it('ignores case and accents, in the title and in the query', () => {
    const list = [item('a', 'Boîte de réception'), item('b', 'Brouillons')]
    assert.deepEqual(titles(rank(list, 'BOITE')), ['Boîte de réception'])
    assert.deepEqual(titles(rank(list, 'réc')), ['Boîte de réception'])
  })

  it('needs every word of the query, in any order', () => {
    assert.deepEqual(titles(rank(LIST, 'mail search')), ['Search mail'])
    assert.deepEqual(titles(rank(LIST, 'go sent')), ['Go to Sent'])
    assert.deepEqual(rank(LIST, 'go zebra'), [])
  })

  it('finds a command by its keywords, after the ones whose title matches', () => {
    assert.deepEqual(titles(rank(LIST, 'logout')), ['Sign out'])
    const list = [item('a', 'Archive', 'sign'), item('b', 'Sign out')]
    assert.deepEqual(titles(rank(list, 'sign')), ['Sign out', 'Archive'])
  })

  it('accepts the letters of a title in order when nothing better matches, last', () => {
    assert.deepEqual(titles(rank(LIST, 'stgs')), ['Open settings', 'Settings: Appearance'])
    assert.deepEqual(rank(LIST, 'qx'), [])
    // three letters are in order in too many titles to count
    assert.deepEqual(rank([item('a', 'Go to Sent')], 'set'), [])
    const list = [item('a', 'Compose'), item('b', 'Go to Contacts')]
    assert.equal(rank(list, 'cmps')[0]?.title, 'Compose')
    // a substring beats scattered letters
    assert.deepEqual(titles(rank([item('a', 'Go to Contacts'), item('b', 'Compose')], 'con')), ['Go to Contacts'])
  })

  it('keeps the registered order between equal matches', () => {
    const list = [item('a', 'Go to Sent'), item('b', 'Go to Spam'), item('c', 'Go to Archive')]
    assert.deepEqual(titles(rank(list, 'go to')), ['Go to Sent', 'Go to Spam', 'Go to Archive'])
  })

  it('does not match on punctuation alone', () => {
    assert.deepEqual(rank(LIST, ':'), [])
  })
})

describe('recent commands', () => {
  it('puts the newest first and lists a command once', () => {
    assert.deepEqual(remember(['a', 'b'], 'c'), ['c', 'a', 'b'])
    assert.deepEqual(remember(['a', 'b', 'c'], 'b'), ['b', 'a', 'c'])
  })

  it('keeps the newest few', () => {
    let list: string[] = []
    for (let i = 0; i < RECENT_MAX + 3; i++) list = remember(list, `c${i}`)
    assert.equal(list.length, RECENT_MAX)
    assert.equal(list[0], `c${RECENT_MAX + 2}`)
  })

  it('reads what was stored, and nothing from a damaged value', () => {
    assert.deepEqual(parseRecent('["a","b"]'), ['a', 'b'])
    for (const bad of [null, '', 'x', '{}', '[1,2]', '["a",3]']) assert.deepEqual(parseRecent(bad), [], String(bad))
  })

  it('shows the recent commands that still exist, newest first', () => {
    assert.deepEqual(titles(recentOf(LIST, ['theme-dark', 'gone', 'compose'])), ['Theme: Dark', 'Compose'])
  })
})
