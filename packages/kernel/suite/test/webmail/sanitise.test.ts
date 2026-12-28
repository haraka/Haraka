import assert from 'node:assert/strict'
import { test } from 'node:test'
import DOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import {
  cleanComposeHtml,
  cleanSignatureHtml,
  createSanitiser,
  FRAME_SANDBOX,
  frameCsp,
  frameDocument,
} from '../../src/webmail/sanitise.ts'

const window = new JSDOM('').window
const sanitise = createSanitiser(DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0]))
const body = (doc: string): string => /<body>([\s\S]*)<\/body>/.exec(doc)?.[1] ?? ''

test('scripts, handlers, forms, frames, meta and base are removed', () => {
  const r = sanitise(
    '<script>alert(1)</script><p onclick="x()">hi</p><form action="https://evil"><input name=a></form><iframe src="https://x"></iframe><meta http-equiv="refresh" content="0;url=https://x"><base href="https://evil/"><object data="x"></object><a href="javascript:alert(1)">j</a><svg><script>1</script></svg>',
    {},
  )
  const b = body(r.document)
  assert.doesNotMatch(b, /script|onclick|<form|<input|<iframe|refresh|<base|<object|javascript:|<svg/i)
  assert.match(b, /<p>hi<\/p>/)
})

test('remote images are blocked, counted and listed; the proxy rewrites them', () => {
  const html =
    '<img src="https://t.example/p.gif" srcset="https://t.example/2x.gif 2x"><table background="http://t.example/bg.png"><tr><td style="background:url(\'https://t.example/s.png\')">x</td></tr></table><img src="https://t.example/p.gif">'
  const blocked = sanitise(html, {})
  assert.equal(blocked.remoteBlocked, 4)
  assert.deepEqual(blocked.remoteUrls, [
    'https://t.example/p.gif',
    'http://t.example/bg.png',
    'https://t.example/s.png',
  ])
  assert.doesNotMatch(body(blocked.document), /\ssrc=|\sbackground=|url\(|srcset/)
  assert.match(body(blocked.document), /data-remote-src="https:\/\/t.example\/p.gif"/)
  assert.match(blocked.document, /img-src data: blob:;/)
  const proxy = {
    source: 'https://mail.example/webmail/image/',
    url: (u: string) => (u.endsWith('bg.png') ? undefined : `/webmail/image/m/${encodeURIComponent(u)}`),
  }
  const proxied = sanitise(html, { proxy })
  assert.equal(proxied.remoteBlocked, 1)
  assert.deepEqual(proxied.remoteUrls, ['http://t.example/bg.png'])
  assert.match(body(proxied.document), /<img src="\/webmail\/image\/m\/https%3A%2F%2Ft.example%2Fp.gif">/)
  assert.match(body(proxied.document), /url\('\/webmail\/image\/m\/https%3A%2F%2Ft.example%2Fs.png'\)/)
  assert.match(body(proxied.document), /<table data-remote-background="http:\/\/t.example\/bg.png">/)
  assert.match(proxied.document, /img-src data: blob: https:\/\/mail.example\/webmail\/image\/;/)
})

test('an image-set loads its first remote image through the proxy, or none', () => {
  const html = "<p style=\"background:image-set('data:image/png;base64,AA' 1x, 'https://t.example/2x.png' 2x)\">x</p>"
  assert.deepEqual(sanitise(html, {}).remoteUrls, ['https://t.example/2x.png'])
  const r = sanitise(html, { proxy: { source: 'https://m/i/', url: (u) => `/i/${u.length}` } })
  assert.match(body(r.document), /background:url\('\/i\/24'\)/)
  assert.equal(r.remoteBlocked, 0)
  const local = sanitise(
    '<style>p{background:image-set("data:a\\"b" 1x, "blob:x" 2x)} q{background:image-set("data:\\"" 1x, "https://t.example/q.png" 2x)}</style>',
    {},
  )
  assert.deepEqual(local.remoteUrls, ['https://t.example/q.png'])
  assert.match(local.document, /p\{background:image-set\("data:a\\"b" 1x, "blob:x" 2x\)\}/)
})

test('style elements keep local rules and lose remote URLs and imports', () => {
  const r = sanitise(
    '<html><head><style>@import url(https://x/a.css); p{color:red;background:url(https://x/b.png)} q{background:url(data:image/png;base64,AA)}</style></head><body><p>x</p></body></html>',
    {},
  )
  assert.equal(r.remoteBlocked, 2)
  assert.match(r.document, /<style>\s*p\{color:red;background:none\}/)
  assert.match(r.document, /url\(data:image\/png;base64,AA\)/)
  assert.doesNotMatch(r.document, /@import/)
})

test('CSS url() in every quoting is read, and unclosed ones cost linear time', () => {
  const r = sanitise(
    `<p style="background:url( 'https://x/a(1).png' )">a</p><p style='background:url("https://x/\\"b.png")'>b</p><p style="x:url(${'\t'.repeat(1 << 16)}">c</p>`,
    {},
  )
  assert.equal(r.remoteBlocked, 2)
  assert.doesNotMatch(r.document, /https:\/\/x/)
})

test('cid: images resolve through the callback; unknown ones are reported', () => {
  const r = sanitise('<img src="cid:logo@x"><img src="cid:%3Cmissing@x%3E">', {
    cid: (id) => (id === 'logo@x' ? 'blob:https://app/1' : undefined),
  })
  assert.match(body(r.document), /src="blob:https:\/\/app\/1"/)
  assert.deepEqual(r.missingCids, ['missing@x'])
  assert.deepEqual(sanitise('<img src="cid:a">', {}).missingCids, ['a'])
})

test('links open outside with noopener; other targets are dropped; data images stay', () => {
  const b = body(
    sanitise(
      '<a href="https://ex.com" target="_self">x</a><a href="mailto:a@b">m</a><div target="_top">d</div><img src="data:image/png;base64,AA">',
      {},
    ).document,
  )
  assert.match(b, /<a href="https:\/\/ex.com" target="_blank" rel="noopener noreferrer">x<\/a>/)
  assert.match(b, /href="mailto:a@b"/)
  assert.match(b, /<div>d<\/div>/)
  assert.match(b, /src="data:image\/png;base64,AA"/)
})

test('the frame document puts the CSP first; the sandbox never allows scripts', () => {
  const doc = frameDocument('<style>x{}</style>', '<p>b</p>')
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<style>x{}'))
  assert.match(frameCsp(), /default-src 'none'/)
  assert.doesNotMatch(FRAME_SANDBOX, /allow-scripts/)
  assert.match(sanitise('plain', {}).document, /<body>plain<\/body>/)
})

test('the hooks stay out of other uses of the same DOMPurify instance', () => {
  const purify = DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0])
  createSanitiser(purify)
  assert.equal(
    purify.sanitize('<style>p{}</style><img src="https://x/y">', { FORCE_BODY: true }),
    '<style>p{}</style><img src="https://x/y">',
  )
})

test('a hook error does not leave the sanitiser in a pass', () => {
  const broken = createSanitiser(DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0]))
  assert.throws(
    () =>
      broken('<img src="cid:x">', {
        cid: () => {
          throw new Error('boom')
        },
      }),
    /boom/,
  )
  assert.equal(broken('<img src="https://x/y">', {}).remoteBlocked, 1)
})

test('cleanComposeHtml keeps formatting and drops active content, styles sheets, ids and classes', () => {
  const purify = DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0])
  createSanitiser(purify)
  assert.equal(
    cleanComposeHtml(
      purify,
      '<b id="x" class="y">bold</b><style>p{}</style><script>1</script><a href="javascript:1">j</a><a href="https://ex.com">ok</a><ul><li style="color:red">i</li></ul><form><input></form>',
    ),
    '<b>bold</b><a>j</a><a href="https://ex.com">ok</a><ul><li style="color:red">i</li></ul>',
  )
})

test('anything that is not data: or blob: counts as remote, however it is spelled', () => {
  const html =
    '<img src="http:t.example/a.gif"><img src="\\\\t.example/b.gif"><img src="/jmap/download/x"><img src="data:image/gif;base64,R0lGOD"><p style="background:url(http:t.example/c.png)">x</p>'
  const r = sanitise(html, {})
  assert.equal(r.remoteBlocked, 4)
  assert.doesNotMatch(body(r.document), /\ssrc="(?!data:)|url\(http/)
  assert.match(body(r.document), /src="data:image\/gif/)
})

test('malformed percent-encoding in a cid: URL never breaks rendering', () => {
  const r = sanitise('<img src="cid:%E0%A4%A"><img src="cid:a%40b">', { cid: () => undefined })
  assert.deepEqual(r.missingCids, ['%E0%A4%A', 'a@b'])
})

test('attributes on <head> never crash sanitisation, and CSS escapes/image-set cannot bypass remote blocking', () => {
  const withHeadAttr = sanitise('<head id="h" class="c"><style>p{color:red}</style></head><body><p>ok</p></body>', {})
  assert.match(withHeadAttr.document, /<style>p\{color:red\}<\/style>/)
  assert.match(body(withHeadAttr.document), /<p>ok<\/p>/)

  const cssBypass = sanitise(
    `<head><style>
      @\\69 mport "https://evil.example/a.css";
      a { background: \\75 rl("https://evil.example/b.png"); }
      b { background-image: image-set("https://evil.example/c.png" 1x); }
      c { background-image: -webkit-image-set('https://evil.example/d.png' 1x); }
    </style></head><body><div style="background:\\75rl(https://evil.example/e.png)">x</div><area href="https://evil.example/f" target="_top"></body>`,
    {},
  )
  assert.equal(cssBypass.remoteBlocked, 5)
  assert.doesNotMatch(cssBypass.document, /evil\.example\/[a-e]/)
  assert.match(
    body(cssBypass.document),
    /<area href="https:\/\/evil\.example\/f" target="_blank" rel="noopener noreferrer">/,
  )
})

test('CSS escapes stay escaped in the output; only the blocked parts go', () => {
  const r = sanitise(
    `<head><style>.md\\:flex{display:flex} .w-1\\/2{width:50%} #\\31 23{color:red} p::before{content:"\\3c/style\\3e"} a{background:\\75 rl(https://evil.example/a.png)}</style></head><body><p class="md:flex">x</p></body>`,
    {},
  )
  assert.equal(r.remoteBlocked, 1)
  assert.match(
    r.document,
    /<style>\.md\\:flex\{display:flex\} \.w-1\\\/2\{width:50%\} #\\31 23\{color:red\} p::before\{content:"\\3c\/style\\3e"\} a\{background:none\}<\/style>/,
  )
  const inline = sanitise(
    '<p style="font-family:\\22 Segoe UI\\22;background:\\75 rl(https://evil.example/b)">x</p>',
    {},
  )
  assert.equal(inline.remoteBlocked, 1)
  assert.match(body(inline.document), /style="font-family:\\22 Segoe UI\\22;background:none"/)
})

test('cleanSignatureHtml keeps formatting and links, and never carries scripts or remote resources', () => {
  const purify = DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0])
  const clean = (html: string) => cleanSignatureHtml(sanitise, purify, html)
  assert.equal(
    clean('<p>Alice<br><b>Example</b> <a href="https://example.com/a">site</a></p>'),
    '<p>Alice<br><b>Example</b> <a href="https://example.com/a" rel="noopener noreferrer">site</a></p>',
  )
  const hostile = clean(
    '<p onclick="x()">Hi</p><script>alert(1)</script><img src="https://t.example/p.gif" onerror="x()">' +
      '<img src="http://t.example/q.gif"><img src="//t.example/r.gif"><img src="/proxy/s.gif"><img src="cid:logo">' +
      '<div style="background:url(https://t.example/b.png);color:red">x</div><table background="https://t.example/t.png"><tr><td>y</td></tr></table>' +
      '<style>@import url(https://t.example/i.css);p{background:url(https://t.example/c.png)}</style>' +
      '<iframe src="https://t.example/f"></iframe><form action="https://t.example/f"><input name=a></form>' +
      '<a href="javascript:alert(1)">j</a><link rel="stylesheet" href="https://t.example/l.css">',
  )
  assert.doesNotMatch(
    hostile,
    /script|onclick|onerror|t\.example|<img|<style|<iframe|<form|<input|<link|javascript:|url\(/i,
  )
  assert.match(hostile, /<p>Hi<\/p>/)
  assert.equal(clean('   '), '')
})
