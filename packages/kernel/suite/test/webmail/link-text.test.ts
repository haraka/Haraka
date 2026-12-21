import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clipLines, findUrls, linkParts } from '../../src/webmail/cal/link-text.ts'

const urls = (text: string) => findUrls(text).map((u) => u.url)

test('http and https addresses are found in running text', () => {
  assert.deepEqual(urls('Join: https://teams.microsoft.com/meet/27405?p=AVJX\nMeeting ID: 274'), [
    'https://teams.microsoft.com/meet/27405?p=AVJX',
  ])
  assert.deepEqual(urls('http://a.test/x and HTTPS://B.test/y'), ['http://a.test/x', 'HTTPS://B.test/y'])
  assert.deepEqual(urls('https://a.test/1 https://a.test/2\nhttps://a.test/3'), [
    'https://a.test/1',
    'https://a.test/2',
    'https://a.test/3',
  ])
  assert.deepEqual(urls('https://a.test/path?q=1&r=2#frag'), ['https://a.test/path?q=1&r=2#frag'])
})

test('trailing punctuation and enclosing brackets are not part of the address', () => {
  for (const text of [
    'see https://a.test/x.',
    'see https://a.test/x,',
    'see https://a.test/x;',
    'see https://a.test/x:',
    'see https://a.test/x!',
    'see https://a.test/x?',
    'see (https://a.test/x)',
    'see (https://a.test/x).',
    'see [https://a.test/x]',
    'see <https://a.test/x>',
    'see {https://a.test/x}',
    'see "https://a.test/x"',
    'see https://a.test/x?!.),',
  ])
    assert.deepEqual(urls(text), ['https://a.test/x'], text)
  assert.deepEqual(
    urls('https://a.test/wiki/A_(b)'),
    ['https://a.test/wiki/A_(b)'],
    'balanced brackets are the address',
  )
  assert.deepEqual(urls('(https://a.test/wiki/A_(b))'), ['https://a.test/wiki/A_(b)'])
})

test('other schemes, bare hosts and half addresses are never found', () => {
  for (const text of [
    'mailto:alice@a.test',
    'javascript:alert(1)',
    'ftp://a.test/x',
    'data:text/html;base64,AAAA',
    'www.a.test',
    'a.test/x',
    'https://',
    'https:// a.test',
    'http',
    'xhttps://a.test',
    'Microsoft Teams Meeting',
    '',
  ])
    assert.deepEqual(urls(text), [], text)
})

test('an absurdly long address is not linked', () => {
  assert.deepEqual(urls(`https://a.test/${'x'.repeat(3000)}`), [])
  assert.equal(urls(`https://a.test/${'x'.repeat(1000)}`).length, 1)
})

test('finding addresses is linear in the text, also for hostile text', () => {
  const hostile = [
    'https://'.repeat(50_000),
    `https://a.test/${')'.repeat(200_000)}`,
    `${'(https://a.test/x'.repeat(30_000)}`,
    `${'http'.repeat(100_000)}`,
    `${'https://a.test/x. '.repeat(30_000)}`,
    `https://a.test/${'.'.repeat(300_000)}`,
  ]
  for (const text of hostile) {
    const start = performance.now()
    findUrls(text)
    linkParts(text)
    assert.ok(performance.now() - start < 1500, `${text.slice(0, 20)}: ${performance.now() - start}ms`)
  }
})

test('text is split into plain parts and links, and nothing is lost', () => {
  const text = 'Join: https://zoom.us/j/1, then <b>bold</b> and (https://a.test/x).'
  const parts = linkParts(text)
  assert.deepEqual(parts, [
    'Join: ',
    { href: 'https://zoom.us/j/1', text: 'https://zoom.us/j/1' },
    ', then <b>bold</b> and (',
    { href: 'https://a.test/x', text: 'https://a.test/x' },
    ').',
  ])
  assert.equal(parts.map((p) => (typeof p === 'string' ? p : p.text)).join(''), text)
  assert.deepEqual(linkParts('no links'), ['no links'])
  assert.deepEqual(linkParts(''), [])
})

test('markup in the text stays text', () => {
  const html = '<a href="https://evil.test/x">click</a><img src=x onerror=alert(1)>'
  const parts = linkParts(html)
  assert.equal(parts.map((p) => (typeof p === 'string' ? p : p.text)).join(''), html)
  for (const p of parts) if (typeof p !== 'string') assert.equal(p.href, 'https://evil.test/x')
  assert.ok(parts.some((p) => typeof p === 'string' && p.includes('<img src=x onerror=alert(1)>')))
})

test('a long address is shown shortened and linked whole', () => {
  const long = `https://teams.microsoft.com/l/meetup-join/${'a'.repeat(300)}`
  const [part] = linkParts(long)
  assert.ok(typeof part === 'object')
  assert.equal(part.href, long)
  assert.ok(part.text.length <= 61)
  assert.ok(part.text.endsWith('…'))
  assert.ok(long.startsWith(part.text.slice(0, -1)))
})

test('a description is clipped to its first lines, keeping the line breaks', () => {
  assert.deepEqual(clipLines('', 3), { text: '', clipped: false })
  assert.deepEqual(clipLines('a\nb\nc', 3), { text: 'a\nb\nc', clipped: false })
  assert.deepEqual(clipLines('a\r\nb\r\nc\r\nd', 3), { text: 'a\nb\nc', clipped: true })
  assert.deepEqual(clipLines('\n\n  \na\n\nb', 2), { text: 'a', clipped: true }, 'leading blank lines are dropped')
  assert.deepEqual(clipLines('a\n\n\n\n\nb', 9), { text: 'a\n\nb', clipped: false }, 'blank runs collapse to one')
  assert.deepEqual(clipLines('x'.repeat(10_000), 3).clipped, true, 'a single huge line is cut')
  assert.ok(clipLines('x'.repeat(10_000), 3).text.length <= 2000)
})
