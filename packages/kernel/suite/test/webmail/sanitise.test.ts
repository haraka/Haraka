import assert from 'node:assert/strict'
import { test } from 'node:test'
import DOMPurify from 'dompurify'
import { JSDOM } from 'jsdom'
import {
  cleanComposeHtml,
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
    { allowRemote: false },
  )
  const b = body(r.document)
  assert.doesNotMatch(b, /script|onclick|<form|<input|<iframe|refresh|<base|<object|javascript:|<svg/i)
  assert.match(b, /<p>hi<\/p>/)
})

test('remote images are blocked and counted; allowRemote keeps them', () => {
  const html =
    '<img src="https://t.example/p.gif" srcset="https://t.example/2x.gif 2x"><table background="http://t.example/bg.png"><tr><td style="background:url(\'https://t.example/s.png\')">x</td></tr></table>'
  const blocked = sanitise(html, { allowRemote: false })
  assert.equal(blocked.remoteBlocked, 3)
  assert.doesNotMatch(body(blocked.document), /\ssrc=|\sbackground=|url\(|srcset/)
  assert.match(body(blocked.document), /data-remote-src="https:\/\/t.example\/p.gif"/)
  assert.match(blocked.document, /img-src data: blob:;/)
  const allowed = sanitise(html, { allowRemote: true })
  assert.equal(allowed.remoteBlocked, 0)
  assert.match(body(allowed.document), /src="https:\/\/t.example\/p.gif"/)
  assert.match(allowed.document, /img-src data: blob: https: http:/)
})

test('style elements keep local rules and lose remote URLs and imports', () => {
  const r = sanitise(
    '<html><head><style>@import url(https://x/a.css); p{color:red;background:url(https://x/b.png)} q{background:url(data:image/png;base64,AA)}</style></head><body><p>x</p></body></html>',
    { allowRemote: false },
  )
  assert.equal(r.remoteBlocked, 2)
  assert.match(r.document, /<style>\s*p\{color:red;background:none\}/)
  assert.match(r.document, /url\(data:image\/png;base64,AA\)/)
  assert.doesNotMatch(r.document, /@import/)
})

test('CSS url() in every quoting is read, and unclosed ones cost linear time', () => {
  const r = sanitise(
    `<p style="background:url( 'https://x/a(1).png' )">a</p><p style='background:url("https://x/\\"b.png")'>b</p><p style="x:url(${'\t'.repeat(1 << 16)}">c</p>`,
    { allowRemote: false },
  )
  assert.equal(r.remoteBlocked, 2)
  assert.doesNotMatch(r.document, /https:\/\/x/)
})

test('cid: images resolve through the callback; unknown ones are reported', () => {
  const r = sanitise('<img src="cid:logo@x"><img src="cid:%3Cmissing@x%3E">', {
    allowRemote: false,
    cid: (id) => (id === 'logo@x' ? 'blob:https://app/1' : undefined),
  })
  assert.match(body(r.document), /src="blob:https:\/\/app\/1"/)
  assert.deepEqual(r.missingCids, ['missing@x'])
  assert.deepEqual(sanitise('<img src="cid:a">', { allowRemote: false }).missingCids, ['a'])
})

test('links open outside with noopener; other targets are dropped; data images stay', () => {
  const b = body(
    sanitise(
      '<a href="https://ex.com" target="_self">x</a><a href="mailto:a@b">m</a><div target="_top">d</div><img src="data:image/png;base64,AA">',
      {
        allowRemote: false,
      },
    ).document,
  )
  assert.match(b, /<a href="https:\/\/ex.com" target="_blank" rel="noopener noreferrer">x<\/a>/)
  assert.match(b, /href="mailto:a@b"/)
  assert.match(b, /<div>d<\/div>/)
  assert.match(b, /src="data:image\/png;base64,AA"/)
})

test('the frame document puts the CSP first; the sandbox never allows scripts', () => {
  const doc = frameDocument('<style>x{}</style>', '<p>b</p>', false)
  assert.ok(doc.indexOf('Content-Security-Policy') < doc.indexOf('<style>x{}'))
  assert.match(frameCsp(false), /default-src 'none'/)
  assert.doesNotMatch(FRAME_SANDBOX, /allow-scripts/)
  assert.match(sanitise('plain', { allowRemote: false }).document, /<body>plain<\/body>/)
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
        allowRemote: false,
        cid: () => {
          throw new Error('boom')
        },
      }),
    /boom/,
  )
  assert.equal(broken('<img src="https://x/y">', { allowRemote: false }).remoteBlocked, 1)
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
  const r = sanitise(html, { allowRemote: false })
  assert.equal(r.remoteBlocked, 4)
  assert.doesNotMatch(body(r.document), /\ssrc="(?!data:)|url\(http/)
  assert.match(body(r.document), /src="data:image\/gif/)
})

test('malformed percent-encoding in a cid: URL never breaks rendering', () => {
  const r = sanitise('<img src="cid:%E0%A4%A"><img src="cid:a%40b">', { allowRemote: false, cid: () => undefined })
  assert.deepEqual(r.missingCids, ['%E0%A4%A', 'a@b'])
})

test('attributes on <head> never crash sanitisation, and CSS escapes/image-set cannot bypass remote blocking', () => {
  const withHeadAttr = sanitise('<head id="h" class="c"><style>p{color:red}</style></head><body><p>ok</p></body>', {
    allowRemote: false,
  })
  assert.match(withHeadAttr.document, /<style>p\{color:red\}<\/style>/)
  assert.match(body(withHeadAttr.document), /<p>ok<\/p>/)

  const cssBypass = sanitise(
    `<head><style>
      @\\69 mport "https://evil.example/a.css";
      a { background: \\75 rl("https://evil.example/b.png"); }
      b { background-image: image-set("https://evil.example/c.png" 1x); }
      c { background-image: -webkit-image-set('https://evil.example/d.png' 1x); }
    </style></head><body><div style="background:\\75rl(https://evil.example/e.png)">x</div><area href="https://evil.example/f" target="_top"></body>`,
    { allowRemote: false },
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
    { allowRemote: false },
  )
  assert.equal(r.remoteBlocked, 1)
  assert.match(
    r.document,
    /<style>\.md\\:flex\{display:flex\} \.w-1\\\/2\{width:50%\} #\\31 23\{color:red\} p::before\{content:"\\3c\/style\\3e"\} a\{background:none\}<\/style>/,
  )
  const inline = sanitise('<p style="font-family:\\22 Segoe UI\\22;background:\\75 rl(https://evil.example/b)">x</p>', {
    allowRemote: false,
  })
  assert.equal(inline.remoteBlocked, 1)
  assert.match(body(inline.document), /style="font-family:\\22 Segoe UI\\22;background:none"/)
})
