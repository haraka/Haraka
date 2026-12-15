import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addressList,
  displayName,
  formatSize,
  fullDate,
  htmlToText,
  hue,
  initials,
  linkify,
  listDate,
  quoteBlocks,
  relativeAge,
} from '../../src/webmail/format.ts'

const now = new Date('2026-11-29T15:00:00Z')
const o = { now, locale: 'en-GB', timeZone: 'UTC' }

test('relativeAge: the largest whole unit, now under a minute', () => {
  assert.equal(relativeAge('2026-11-29T14:59:30Z', o), 'now')
  assert.equal(relativeAge('2026-11-29T14:55:00Z', o), '5 minutes ago')
  assert.equal(relativeAge('2026-11-29T12:00:00Z', o), '3 hours ago')
  assert.equal(relativeAge('2026-11-28T12:00:00Z', o), 'yesterday')
  assert.equal(relativeAge('2026-11-15T12:00:00Z', o), '2 weeks ago')
  assert.equal(relativeAge('2026-08-01T12:00:00Z', o), '4 months ago')
  assert.equal(relativeAge('2024-11-01T12:00:00Z', o), '2 years ago')
  assert.equal(relativeAge(new Date().toISOString(), { locale: 'en-GB' }), 'now')
})

test('listDate: time today, day this year, full date before', () => {
  assert.equal(listDate('2026-11-29T09:05:00Z', o), '9:05')
  assert.equal(listDate('2026-03-02T09:05:00Z', o), '2 Mar')
  assert.equal(listDate('2025-03-02T09:05:00Z', o), '2 Mar 2025')
  assert.equal(typeof listDate('2025-03-02T09:05:00Z'), 'string')
  assert.match(fullDate('2026-11-29T09:05:00Z', o), /29 November 2026/)
  assert.equal(typeof fullDate('2026-11-29T09:05:00Z'), 'string')
  // formats are reused per locale and zone, never across them
  assert.equal(listDate('2026-11-29T09:05:00Z', { ...o, timeZone: 'America/New_York' }), '4:05')
  assert.equal(listDate('2026-11-29T09:05:00Z', { ...o, locale: 'en-US' }), '9:05 AM')
  assert.equal(listDate('2026-11-29T09:05:00Z', o), '9:05')
})

test('formatSize', () => {
  assert.equal(formatSize(512), '512 B')
  assert.equal(formatSize(1536), '1.5 KB')
  assert.equal(formatSize(200 * 1024), '200 KB')
  assert.equal(formatSize(5 * 1024 ** 3), '5.0 GB')
  assert.equal(formatSize(5000 * 1024 ** 3), '5000 GB')
})

test('names, initials, hue', () => {
  assert.equal(displayName({ name: '  ', email: 'a@b' }), 'a@b')
  assert.equal(
    addressList([
      { name: 'A B', email: 'a@b' },
      { name: null, email: 'c@d' },
    ]),
    'A B, c@d',
  )
  assert.equal(addressList(null), '')
  assert.equal(initials({ name: 'Ada Lovelace (work)', email: 'a@b' }), 'AW')
  assert.equal(initials({ name: 'Ada', email: 'a@b' }), 'A')
  assert.equal(initials({ name: '—', email: '' }), '?')
  assert.equal(hue('A@b.c'), hue('a@B.C'))
  assert.ok(hue('x@y') >= 0 && hue('x@y') < 360)
})

test('linkify', () => {
  assert.deepEqual(linkify('see https://ex.com/a?b=1. and www.ex.org, mail me@ex.com!'), [
    { text: 'see ' },
    { url: 'https://ex.com/a?b=1', text: 'https://ex.com/a?b=1' },
    { text: '. and ' },
    { url: 'https://www.ex.org', text: 'www.ex.org' },
    { text: ', mail ' },
    { url: 'mailto:me@ex.com', text: 'me@ex.com' },
    { text: '!' },
  ])
  assert.deepEqual(linkify('(https://en.wikipedia.org/wiki/X_(y))'), [
    { text: '(' },
    { url: 'https://en.wikipedia.org/wiki/X_(y))', text: 'https://en.wikipedia.org/wiki/X_(y))' },
  ])
  assert.deepEqual(linkify(''), [])
})

test('quoteBlocks', () => {
  assert.deepEqual(quoteBlocks('hi\r\n> a\n>> b\n> c\nbye'), [
    { level: 0, text: 'hi' },
    { level: 1, text: 'a' },
    { level: 2, text: 'b' },
    { level: 1, text: 'c' },
    { level: 0, text: 'bye' },
  ])
})

test('htmlToText', () => {
  assert.equal(
    htmlToText(
      '<head><title>x</title></head><style>p{}</style><p>One&nbsp;&amp; two</p><ul><li>a</li></ul>x<br>y &#65;&#x42; &bogus; &#99999999;',
    ),
    'One & two\n\n• a\nx\ny AB &bogus; &#99999999;',
  )
  assert.equal(htmlToText('a<div>b</div>\n\n\n\nc'), 'a\nb\n\nc')
  assert.equal(htmlToText('<script>x<b>y</b> <i'), 'xy <i')
  assert.equal(htmlToText('<header>a</header><x-li>b'), 'ab')
  // quadratic before: each unclosed '<' was scanned to the end of the message
  assert.equal(htmlToText('<p<t'.repeat(1 << 16)), '<p<t'.repeat(1 << 16))
})

test('linkify and quoteBlocks stay linear on hostile text', () => {
  const dots = 'a.'.repeat(1 << 16)
  assert.deepEqual(linkify(dots), [{ text: dots }])
  assert.deepEqual(linkify('x.y+z@ex.org!!'), [{ url: 'mailto:x.y+z@ex.org', text: 'x.y+z@ex.org' }, { text: '!!' }])
  assert.deepEqual(quoteBlocks('> \u2028a'), [{ level: 1, text: '\u2028a' }])
  assert.equal(quoteBlocks(`${'> '.repeat(1 << 16)}\u2028`)[0]?.level, 1 << 16)
})

test('snippetSegments reads escaped text and marks only', async () => {
  const { snippetSegments } = await import('../../src/webmail/format.ts')
  assert.deepEqual(snippetSegments('a &lt;b&gt; <mark>Q3 &amp; co</mark> &quot;x&#39; <b>raw</b>'), [
    { text: 'a <b> ', mark: false },
    { text: 'Q3 & co', mark: true },
    { text: ' "x\' <b>raw</b>', mark: false },
  ])
  assert.deepEqual(snippetSegments(''), [])
})
