import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { and, parseDate, parseSearch, parseSize, searchFilter, tokenize } from '../../src/webmail/search.ts'
import { inZone } from './support/zone.ts'

const now = new Date('2026-11-29T15:00:00Z')
const opts = {
  now,
  tzOffsetMinutes: 0,
  mailbox: (n: string) => ({ sent: 'M-sent', work: 'M-work', 'work/clients': 'M-clients' })[n.toLowerCase()],
}
const p = (q: string) => parseSearch(q, opts)

describe('parseSearch', () => {
  test('empty input has no filter', () => {
    assert.deepEqual(p('   '), { filter: null, terms: [], scoped: false, errors: [] })
  })

  test('free text and field operators merge into one condition', () => {
    const r = p('budget from:bob has:attachment')
    assert.deepEqual(r.filter, { text: 'budget', from: 'bob', hasAttachment: true })
    assert.deepEqual(r.terms, ['budget'])
  })

  test('repeated keys become an AND operator', () => {
    assert.deepEqual(p('alpha beta').filter, { operator: 'AND', conditions: [{ text: 'alpha' }, { text: 'beta' }] })
  })

  test('quoted phrases and quoted field values', () => {
    assert.deepEqual(p('"exact phrase" subject:"q3 plan"').filter, { text: 'exact phrase', subject: 'q3 plan' })
    assert.deepEqual(p('"unterminated').filter, { text: 'unterminated' })
    assert.deepEqual(p('""').filter, { text: '' })
  })

  test('negation, OR and parentheses', () => {
    assert.deepEqual(p('-from:alice').filter, { operator: 'NOT', conditions: [{ from: 'alice' }] })
    assert.deepEqual(p('from:a OR from:b').filter, { operator: 'OR', conditions: [{ from: 'a' }, { from: 'b' }] })
    assert.deepEqual(p('(from:a OR from:b) OR c').filter, {
      operator: 'OR',
      conditions: [{ operator: 'OR', conditions: [{ from: 'a' }, { from: 'b' }] }, { text: 'c' }],
    })
    assert.deepEqual(p('x -(y z)').filter, {
      operator: 'AND',
      conditions: [
        { text: 'x' },
        { operator: 'NOT', conditions: [{ operator: 'AND', conditions: [{ text: 'y' }, { text: 'z' }] }] },
      ],
    })
    assert.deepEqual(p('-x').terms, [])
    assert.deepEqual(p('a - b').filter, { operator: 'AND', conditions: [{ text: 'a' }, { text: '-' }, { text: 'b' }] })
    assert.deepEqual(p('OR a').filter, { operator: 'AND', conditions: [{ text: 'OR' }, { text: 'a' }] })
  })

  test('a dangling - or unbalanced parentheses', () => {
    assert.equal(p('-').filter !== null, true)
    assert.deepEqual(p('a -').filter, { operator: 'AND', conditions: [{ text: 'a' }, { text: '-' }] })
    assert.deepEqual(tokenize('-'), [{ kind: 'word', field: undefined, value: '-', quoted: false }])
    const open = p('(a b')
    assert.deepEqual(open.errors, ['missing )'])
    const close = p('a) b')
    assert.deepEqual(close.errors, ['unmatched )'])
    assert.deepEqual(close.filter, { operator: 'AND', conditions: [{ text: 'a' }, { text: 'b' }] })
    assert.deepEqual(p('a )').filter, { text: 'a' })
    assert.deepEqual(p(') a').filter, { text: 'a' })
    assert.equal(p('a OR').filter !== null, true)
    assert.deepEqual(p('a -)').filter, { text: 'a' })
    assert.deepEqual(p('(-) b').filter, { text: 'b' })
  })

  test('is: and has: keywords', () => {
    assert.deepEqual(p('is:unread').filter, { notKeyword: '$seen' })
    assert.deepEqual(p('is:starred').filter, { hasKeyword: '$flagged' })
    assert.deepEqual(p('has:star').filter, { hasKeyword: '$flagged' })
    assert.deepEqual(p('is:answered').filter, { hasKeyword: '$answered' })
    assert.deepEqual(p('is:bogus').errors, ['cannot read is:bogus'])
    assert.deepEqual(p('has:bogus').errors, ['cannot read has:bogus'])
  })

  test('in: resolves folders and scopes the search', () => {
    const r = p('in:Sent report')
    assert.deepEqual(r.filter, { inMailbox: 'M-sent', text: 'report' })
    assert.equal(r.scoped, true)
    assert.deepEqual(p('in:work/clients').filter, { inMailbox: 'M-clients' })
    assert.deepEqual(p('in:all x'), { filter: { text: 'x' }, terms: ['x'], scoped: true, errors: [] })
    assert.deepEqual(p('in:nowhere').errors, ['no folder "nowhere"'])
    assert.deepEqual(parseSearch('in:x').errors, ['no folder "x"'])
  })

  test('subject and body terms are highlighted; from/to are not', () => {
    assert.deepEqual(p('subject:alpha body:beta from:c to:d cc:e bcc:f').terms, ['alpha', 'beta', 'e', 'f'])
  })

  test('dates are local midnights in UTC', () => {
    assert.deepEqual(p('after:2026-11-01 before:2026/11/15').filter, {
      after: '2026-11-01T00:00:00Z',
      before: '2026-11-15T00:00:00Z',
    })
    assert.deepEqual(parseSearch('after:2026-11-01', { ...opts, tzOffsetMinutes: -60 }).filter, {
      after: '2026-10-31T23:00:00Z',
    })
    assert.deepEqual(p('before:2026-02-30').errors, ['cannot read before:2026-02-30'])
    assert.deepEqual(p('before:soon').errors, ['cannot read before:soon'])
    // a date outside what a UTCDate can say is unreadable, not an exception or a malformed date
    assert.deepEqual(p('before:300000y').errors, ['cannot read before:300000y'])
    assert.deepEqual(p('after:99999999d').errors, ['cannot read after:99999999d'])
    assert.deepEqual(parseSearch('before:300000y', { now: new Date('2026-11-29T12:00:00Z') }).errors, [
      'cannot read before:300000y',
    ])
  })

  test('nesting deeper than a person types is an error, not a stack overflow', () => {
    assert.deepEqual(p('('.repeat(20_000)).errors, ['too deeply nested'])
    assert.deepEqual(p(`${'-('.repeat(20_000)}x`), {
      filter: null,
      terms: [],
      scoped: false,
      errors: ['too deeply nested'],
    })
    assert.deepEqual(p(`${'('.repeat(30)}x${')'.repeat(30)}`).filter, { text: 'x' })
  })

  test('sizes', () => {
    assert.deepEqual(p('larger:1M smaller:2mb').filter, { minSize: 1048576, maxSize: 2097152 })
    assert.deepEqual(p('larger:huge').errors, ['cannot read larger:huge'])
  })

  test('an unknown field is plain text', () => {
    assert.deepEqual(p('tag:x').filter, { text: 'tag:x' })
  })

  test('label: finds a label by slug or by name, and says when there is none', () => {
    const label = (v: string) => (v === 'work' || v.toLowerCase() === 'job' ? 'work' : undefined)
    const q = (s: string) => parseSearch(s, { label })
    assert.deepEqual(q('label:work').filter, { hasKeyword: '$label.work' })
    assert.deepEqual(q('label:"Job" from:a@b.example').filter, { hasKeyword: '$label.work', from: 'a@b.example' })
    assert.deepEqual(q('-label:work').filter, { operator: 'NOT', conditions: [{ hasKeyword: '$label.work' }] })
    assert.deepEqual(q('label:nope').errors, ['no label "nope"'])
    assert.deepEqual(q('label:nope').filter, null)
    assert.deepEqual(p('label:work').errors, ['no label "work"'], 'without definitions there is none')
  })

  test('the clock defaults to now', () => {
    assert.ok(parseSearch('after:today').filter !== null)
  })
})

test('parseDate relative forms', () => {
  assert.equal(parseDate('today', now, 0), '2026-11-29T00:00:00Z')
  assert.equal(parseDate('yesterday', now, 0), '2026-11-28T00:00:00Z')
  assert.equal(parseDate('7d', now, 0), '2026-11-22T00:00:00Z')
  assert.equal(parseDate('2w', now, 0), '2026-11-15T00:00:00Z')
  assert.equal(parseDate('3m', now, 0), '2026-08-29T00:00:00Z')
  assert.equal(parseDate('1y', now, 0), '2025-11-29T00:00:00Z')
  // 23:30 UTC is already the next day at UTC+1
  assert.equal(parseDate('today', new Date('2026-11-29T23:30:00Z'), -60), '2026-11-29T23:00:00Z')
})

test('parseDate without an offset: the host zone, at the offset of each date', () => {
  inZone('Europe/Berlin', () => {
    assert.equal(parseDate('today', new Date('2026-11-29T23:30:00Z')), '2026-11-29T23:00:00Z')
    // asked in winter, a summer date is still CEST midnight
    assert.equal(parseDate('2026-07-01', now), '2026-06-30T22:00:00Z')
    assert.equal(parseDate('6m', now), '2026-05-28T22:00:00Z')
    assert.deepEqual(parseSearch('after:2026-07-01', { now }).filter, { after: '2026-06-30T22:00:00Z' })
  })
})

test('parseSize', () => {
  assert.equal(parseSize('512'), 512)
  assert.equal(parseSize('1.5k'), 1536)
  assert.equal(parseSize('2G'), 2 * 1024 ** 3)
  assert.equal(parseSize('3x'), undefined)
})

test('searchFilter adds the default scope unless in: was given', () => {
  assert.equal(searchFilter(p(''), ['T']), null)
  assert.deepEqual(searchFilter(p('x'), ['T', 'J']), { text: 'x', inMailboxOtherThan: ['T', 'J'] })
  assert.deepEqual(searchFilter(p('x'), []), { text: 'x' })
  assert.deepEqual(searchFilter(p('in:sent x'), ['T']), { inMailbox: 'M-sent', text: 'x' })
})

test('and() keeps operators and splits clashing keys', () => {
  assert.deepEqual(and([{ text: 'a' }]), { text: 'a' })
  assert.deepEqual(
    and([{ text: 'a' }, { operator: 'NOT', conditions: [{ text: 'b' }] }, { text: 'c' }, { from: 'd' }]),
    {
      operator: 'AND',
      conditions: [{ text: 'a', from: 'd' }, { text: 'c' }, { operator: 'NOT', conditions: [{ text: 'b' }] }],
    },
  )
})
