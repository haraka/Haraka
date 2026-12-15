import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  child,
  elements,
  MAX_XML_ATTRIBUTES,
  MAX_XML_NODES,
  parseXml,
  serializeXml,
  textOf,
  type XmlElement,
  XmlError,
  x,
} from '#dav'

describe('parseXml', () => {
  it('resolves prefixes, default namespaces and attributes', () => {
    const el = parseXml(
      '<?xml version="1.0" encoding="utf-8"?>\n<!-- c --><D:propfind xmlns:D="DAV:" xmlns="urn:x"><D:prop><foo a="1" D:b="2"/><bar xmlns=""/></D:prop></D:propfind>',
    )
    assert.equal(el.name, '{DAV:}propfind')
    const prop = child(el, '{DAV:}prop')
    assert.ok(prop)
    const [foo, bar] = elements(prop)
    assert.equal(foo?.name, '{urn:x}foo')
    assert.deepEqual(foo?.attrs, { a: '1', '{DAV:}b': '2' })
    assert.equal(bar?.name, '{}bar')
  })

  it('decodes entities, character references and CDATA, and normalises line ends', () => {
    const el = parseXml('<a>&lt;&gt;&amp;&quot;&apos;&#65;&#x42;<![CDATA[<x>&amp;]]>\r\nz&#13;</a>')
    assert.equal(textOf(el), `<>&"'AB<x>&amp;\nz\r`)
  })

  it('accepts a BOM and bytes', () => {
    assert.equal(parseXml(new TextEncoder().encode('\uFEFF<a/>')).local, 'a')
  })

  for (const [name, doc] of [
    ['DOCTYPE (XXE)', '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'],
    ['an undeclared entity', '<a>&x;</a>'],
    ['a bad character reference', '<a>&#0;</a>'],
    ['an unterminated reference', '<a>&amp</a>'],
    ['an undeclared prefix', '<p:a/>'],
    ['an undeclared attribute prefix', '<a p:b="1"/>'],
    ['mismatched tags', '<a></b>'],
    ['an unclosed element', '<a><b></b>'],
    ['two roots', '<a/><b/>'],
    ['text outside the root', 'x<a/>'],
    ['no root', '<!-- only -->'],
    ['a duplicate attribute', '<a b="1" b="2"/>'],
    ['a duplicate namespaced attribute', '<a xmlns:p="u" xmlns:q="u" p:b="1" q:b="2"/>'],
    ['"<" in an attribute', '<a b="<"/>'],
    ['an unterminated attribute', '<a b="1/>'],
    ['a bad attribute', '<a b/>'],
    ['attributes without space', '<a b="1"c="2"/>'],
    ['a bad element name', '<1a/>'],
    ['a bad attribute name', '<a 1b="x"/>'],
    ['a bad start tag', '< a/>'],
    ['an unterminated start tag', '<a b="1"'],
    ['an unterminated end tag', '<a></a'],
    ['an unterminated comment', '<a><!-- x</a>'],
    ['an unterminated PI', '<?xml version="1.0"'],
    ['an unterminated CDATA section', '<a><![CDATA[x</a>'],
    ['CDATA outside the root', '<![CDATA[x]]><a/>'],
    ['"]]>" in text', '<a>]]></a>'],
    ['a control character', '<a>\u0001</a>'],
    ['rebinding xml', '<a xmlns:xml="urn:x"/>'],
    ['binding xmlns', '<a xmlns:xmlns="urn:x"/>'],
    ['an empty prefixed namespace', '<a xmlns:p=""/>'],
    ['content after the root', '<a/><b>'],
  ] as const)
    it(`refuses ${name}`, () => assert.throws(() => parseXml(doc), XmlError))

  it('refuses more than MAX_XML_ATTRIBUTES attributes and namespace declarations on one tag', () => {
    const attrs = (n: number) => Array.from({ length: n }, (_, i) => ` a${i}=""`).join('')
    assert.equal(Object.keys(parseXml(`<x${attrs(MAX_XML_ATTRIBUTES)}/>`).attrs).length, MAX_XML_ATTRIBUTES)
    assert.throws(() => parseXml(`<x${attrs(MAX_XML_ATTRIBUTES + 1)}/>`), /too many attributes/)
    const declarations = Array.from({ length: MAX_XML_ATTRIBUTES + 1 }, (_, i) => ` xmlns:p${i}="u"`).join('')
    assert.throws(() => parseXml(`<x${declarations}/>`), /too many attributes/)
  })

  it('counts attributes against MAX_XML_NODES', () => {
    assert.throws(() => parseXml(`<r>${'<e a="1"/>'.repeat(MAX_XML_NODES / 2)}</r>`), /too many nodes/)
  })

  it('resolves prefixes through the ancestors without copying their scopes', () => {
    const decl = (level: number, n: number) =>
      Array.from({ length: n }, (_, i) => ` xmlns:p${level}x${i}="urn:${level}:${i}"`).join('')
    const nest = (levels: number, n: number, inner: string) =>
      `<d:propfind xmlns:d="DAV:">${Array.from({ length: levels }, (_, l) => `<n${decl(l, n)}>`).join('')}${inner}${'</n>'.repeat(levels)}</d:propfind>`
    let el = parseXml(nest(3, 4, '<d:prop xmlns:z="urn:z"><z:a/><p1x3:b/></d:prop><p0x1:c/>'))
    for (let l = 0; l < 3; l++) el = elements(el).at(-1) as XmlElement
    const [first] = elements(el, '{DAV:}prop')
    assert.deepEqual(
      elements(first as XmlElement).map((e) => e.name),
      ['{urn:z}a', '{urn:1:3}b'],
    )
    assert.equal(elements(el).at(-1)?.name, '{urn:0:1}c')
    // the same declarations, in scope for 20,000 children or closed before them: a copied scope costs the difference
    const open = Array.from({ length: 60 }, (_, l) => `<n${decl(l, MAX_XML_ATTRIBUTES)}>`).join('')
    const children = '<d:prop xmlns:z="urn:z"/>'.repeat(20_000)
    const fastest = (doc: string) => {
      let best = Number.POSITIVE_INFINITY
      for (let run = 0; run < 3; run++) {
        const started = performance.now()
        parseXml(doc)
        best = Math.min(best, performance.now() - started)
      }
      return best
    }
    const outside = fastest(`<d:propfind xmlns:d="DAV:">${open}${'</n>'.repeat(60)}${children}</d:propfind>`)
    const inside = fastest(`<d:propfind xmlns:d="DAV:">${open}${children}${'</n>'.repeat(60)}</d:propfind>`)
    assert.ok(inside / outside < 10, `${inside.toFixed(0)} ms in scope against ${outside.toFixed(0)} ms`)
  })

  it('refuses deep nesting', () => {
    assert.throws(() => parseXml(`${'<a>'.repeat(100)}${'</a>'.repeat(100)}`), /nested/)
  })

  it('refuses more than MAX_XML_NODES elements and text nodes', () => {
    const flat = (n: number, member: string) => `<r>${member.repeat(n)}</r>`
    assert.equal(parseXml(flat(MAX_XML_NODES - 1, '<a/>')).children.length, MAX_XML_NODES - 1)
    assert.throws(() => parseXml(flat(MAX_XML_NODES, '<a/>')), /too many nodes/)
    assert.throws(() => parseXml(flat(MAX_XML_NODES / 2, '<a/> ')), /too many nodes/)
    assert.throws(() => parseXml(flat(MAX_XML_NODES, '<!---->x')), /too many nodes/)
  })

  it('refuses invalid UTF-8', () => {
    assert.throws(() => parseXml(new Uint8Array([0x3c, 0x61, 0xff, 0x2f, 0x3e])), TypeError)
  })
})

describe('serializeXml', () => {
  it('declares every namespace once on the root, with the usual prefixes', () => {
    const doc = x(
      '{DAV:}multistatus',
      {},
      x('{DAV:}response', {}, x('{urn:ietf:params:xml:ns:carddav}address-data', { version: '4.0' }, 'a\r\nb & <c>')),
      x('{urn:other}thing', { '{urn:other}attr': 'q"\n\t', '{}plain': 'p' }),
      x('{}bare'),
      null,
      [x('{DAV:}x')],
    )
    const s = serializeXml(doc)
    assert.match(
      s,
      /^<\?xml version="1.0" encoding="utf-8"\?>\n<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:x0="urn:other">/,
    )
    assert.match(s, /a&#13;\nb &amp; &lt;c&gt;/)
    assert.match(s, /<x0:thing x0:attr="q&quot;&#10;&#9;" plain="p"\/>/)
    const back = parseXml(s)
    assert.equal(textOf(back).includes('a\r\nb & <c>'), true)
    assert.equal(elements(back).length, 4)
  })

  it('writes xml: attributes without declaring the prefix, and replaces characters XML cannot carry', () => {
    const s = serializeXml(x('{DAV:}a', { '{http://www.w3.org/XML/1998/namespace}lang': 'en' }, 'bad\u0001'), false)
    assert.equal(s, '<d:a xmlns:d="DAV:" xml:lang="en">bad\uFFFD</d:a>')
  })
})
