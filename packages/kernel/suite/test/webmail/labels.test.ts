import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isLabels,
  knownLabels,
  LABEL_COLORS,
  LABEL_ICONS,
  labelKeyword,
  labelsOn,
  MAX_LABELS,
  newSlug,
  slugFor,
  slugOfKeyword,
  sortedLabels,
} from '../../src/webmail/labels.ts'

const none = () => false
const def = (name: string) => ({ name, color: 'red' as const, icon: 'tag' as const })

describe('label slugs', () => {
  it('fold a name to lower case ASCII words joined by hyphens', () => {
    assert.equal(newSlug('Factures', none), 'factures')
    assert.equal(newSlug('  Été — Œuvres & Straße  ', none), 'ete-oeuvres-strasse')
    assert.equal(newSlug('Crème brûlée', none), 'creme-brulee')
    assert.equal(newSlug('A/B  C', none), 'a-b-c')
  })

  it('stop at 40 characters without a trailing hyphen', () => {
    const slug = newSlug(`${'a'.repeat(39)} bcd`, none)
    assert.equal(slug, 'a'.repeat(39))
    assert.equal(newSlug('x'.repeat(80), none).length, 40)
  })

  it('give a name with no letters or digits "l" and six hex digits', () => {
    assert.match(newSlug('日本語', none), /^l[0-9a-f]{6}$/)
    assert.match(newSlug('!!!', none), /^l[0-9a-f]{6}$/)
    assert.equal(
      newSlug('🔥', none, () => 'l0a0b0c'),
      'l0a0b0c',
    )
  })

  it('count up when the slug is taken, inside the 40 characters', () => {
    const taken = new Set(['work', 'work-2'])
    assert.equal(
      newSlug('Work', (s) => taken.has(s)),
      'work-3',
    )
    const long = 'y'.repeat(40)
    assert.equal(
      newSlug(long, (s) => s === long),
      `${'y'.repeat(38)}-2`,
    )
  })

  it('make a keyword that is a valid Sieve and IMAP flag, and read back', () => {
    for (const name of ['Factures', 'a b', '日本語', 'x'.repeat(99)]) {
      const keyword = labelKeyword(newSlug(name, none))
      assert.match(keyword, /^\$label\.[a-z0-9][a-z0-9-]{0,39}$/)
      assert.equal(slugOfKeyword(keyword), keyword.slice(7))
    }
    for (const other of ['$seen', '$label.', '$label.A', '$label.a b', '$label.-x', 'label.x', '$masked.abc'])
      assert.equal(slugOfKeyword(other), null, other)
  })
})

describe('label definitions', () => {
  it('accept a record of valid definitions, every colour and every icon', () => {
    assert.ok(isLabels({}))
    assert.ok(isLabels({ work: def('Work') }))
    for (const [i, color] of LABEL_COLORS.entries())
      assert.ok(isLabels({ [`c${i}`]: { name: color, color, icon: LABEL_ICONS[i % LABEL_ICONS.length] } }))
    for (const [i, icon] of LABEL_ICONS.entries())
      assert.ok(isLabels({ [`i${i}`]: { name: icon, color: 'blue', icon } }))
  })

  it('refuse a colour or icon outside the palette, a bad name, a bad slug and a value that is no record', () => {
    const bad: unknown[] = [
      { a: { ...def('A'), color: '#ff0000' } },
      { a: { ...def('A'), color: 'pink ' } },
      { a: { ...def('A'), icon: 'rocket' } },
      { a: { name: 'A', color: 'red' } },
      { a: def('') },
      { a: def('   ') },
      { a: def('x'.repeat(65)) },
      { a: def('tab\there') },
      { a: { ...def('A'), name: 5 } },
      { A: def('A') },
      { 'a b': def('A') },
      { '-a': def('A') },
      { [`a${'b'.repeat(40)}`]: def('A') },
      { '': def('A') },
      { a: null },
      { a: 'A' },
      [],
      null,
      'x',
      7,
    ]
    for (const v of bad) assert.equal(isLabels(v), false, JSON.stringify(v))
  })

  it('refuse two labels with the same name, ignoring case and accents', () => {
    assert.equal(isLabels({ a: def('Été'), b: def('ete') }), false)
    assert.ok(isLabels({ a: def('Été'), b: def('Été 2') }))
  })

  it('allow 100 labels and refuse 101', () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${i}`, def(`Label ${i}`)]))
    assert.equal(MAX_LABELS, 100)
    assert.ok(isLabels(many(100)))
    assert.equal(isLabels(many(101)), false)
  })

  it('store the three known properties and the trimmed name', () => {
    const stored = knownLabels({ a: { ...def('  A '), sortOrder: 3, extra: true } as never })
    assert.deepEqual(stored, { a: { name: 'A', color: 'red', icon: 'tag' } })
  })
})

describe('label lookups', () => {
  const labels = { a: def('Été'), b: def('Zèbre'), c: def('alpha'), d: def('Beta') }

  it('sort by name ignoring case and accents', () => {
    assert.deepEqual(
      sortedLabels(labels).map((l) => l.slug),
      ['c', 'd', 'a', 'b'],
    )
  })

  it('list the labels a message carries, and ignore a keyword with no definition', () => {
    const keywords = { $seen: true, '$label.b': true, '$label.a': true, '$label.gone': true } as const
    assert.deepEqual(
      labelsOn(keywords, labels).map((l) => l.slug),
      ['a', 'b'],
    )
    assert.deepEqual(labelsOn({}, labels), [])
  })

  it('answer a search value: a slug first, then a name ignoring case and accents', () => {
    assert.equal(slugFor(labels, 'a'), 'a')
    assert.equal(slugFor(labels, 'ETE'), 'a')
    assert.equal(slugFor(labels, 'zebre'), 'b')
    assert.equal(slugFor(labels, 'nope'), undefined)
    assert.equal(slugFor({ x: def('y'), y: def('x') }, 'x'), 'x', 'a slug wins over another label’s name')
  })
})
