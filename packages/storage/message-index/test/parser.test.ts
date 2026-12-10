import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_LIMITS, MimeParser, type Node, partNumber } from '../src/parser.ts'
import { bytes, parse, slice } from './support.ts'

const mixed = (b: string, ...parts: string[]) =>
  `Content-Type: multipart/mixed; boundary=${b}\r\n\r\n${parts.map((p) => `--${b}\r\n${p}\r\n`).join('')}--${b}--\r\n`

/** section, header, body of every node in tree order */
function shape(text: string, node: Node): unknown[] {
  const out: unknown[] = [[node.section, node.mediaType, slice(text, node.header), slice(text, node.body), node.lines]]
  for (const c of node.children) out.push(...shape(text, c))
  if (node.message) out.push(...shape(text, node.message))
  return out
}

describe('MIME parser: ranges', () => {
  it('splits a single part into header and body, the blank line in the header', () => {
    const m = 'Subject: x\r\n\r\nbody\r\nmore\r\n'
    assert.deepEqual(shape(m, parse(m)), [['', 'text/plain', 'Subject: x\r\n\r\n', 'body\r\nmore\r\n', 2]])
    assert.equal(partNumber(parse(m)), '1')
  })

  it('has a header-only message when no blank line comes', () => {
    const m = 'From: a@b\r\nSubject: x'
    assert.deepEqual(shape(m, parse(m)), [['', 'text/plain', m, '', 0]])
    assert.deepEqual(shape('', parse('')), [['', 'text/plain', '', '', 0]])
  })

  it('gives the line break before a boundary to the boundary (RFC 2046 §5.1.1)', () => {
    const m = mixed('zz', 'Content-Type: text/plain\r\n\r\npart one', '\r\ntwo\r\n')
    assert.deepEqual(shape(m, parse(m)), [
      ['', 'multipart/mixed', 'Content-Type: multipart/mixed; boundary=zz\r\n\r\n', m.slice(46), 9],
      ['1', 'text/plain', 'Content-Type: text/plain\r\n\r\n', 'part one', 0],
      ['2', 'text/plain', '\r\n', 'two\r\n', 1],
    ])
  })

  it('takes the line break from a header when the body is empty', () => {
    const m = 'Content-Type: multipart/mixed; boundary=zz\r\n\r\n--zz\r\n\r\n--zz\r\nX: y\r\n--zz--\r\n'
    const root = parse(m)
    assert.deepEqual(
      root.children.map((c) => [slice(m, c.header), slice(m, c.body)]),
      [
        ['', ''],
        ['X: y', ''],
      ],
    )
  })

  it('matches boundaries as prefixes, with padding, and picks the longest', () => {
    const m =
      'Content-Type: multipart/mixed; boundary="ab"\r\n\r\npre\r\n--ab  \r\n' +
      'Content-Type: multipart/mixed; boundary="abc"\r\n\r\n--abcjunk\r\n\r\ninner\r\n--abc--\r\n--abjunk\r\n\r\nlast\r\n--ab--\r\nepilogue\r\n'
    const root = parse(m)
    assert.deepEqual(shape(m, root).slice(1), [
      [
        '1',
        'multipart/mixed',
        'Content-Type: multipart/mixed; boundary="abc"\r\n\r\n',
        '--abcjunk\r\n\r\ninner\r\n--abc--\r\n',
        4,
      ],
      ['1.1', 'text/plain', '\r\n', 'inner', 0],
      ['2', 'text/plain', '\r\n', 'last', 0],
    ])
    assert.deepEqual([...root.problems], [])
  })

  it('keeps the line break in enclosing parts when the inner part ends empty or after its close delimiter', () => {
    const m =
      'Content-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: message/rfc822\r\n\r\nFrom: a@b\r\nSubject: x\r\n' +
      '--m\r\nContent-Type: message/rfc822\r\n\r\nFrom: a@b\r\n\r\nbody\r\n--m--\r\n'
    const [one, two] = parse(m).children as [Node, Node]
    assert.equal(slice(m, one.body), 'From: a@b\r\nSubject: x\r\n')
    assert.equal(slice(m, one.message?.header as Node['header']), 'From: a@b\r\nSubject: x')
    assert.equal(slice(m, two.body), 'From: a@b\r\n\r\nbody')
    const digest =
      'Content-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\nContent-Type: multipart/digest; boundary=d\r\n\r\n' +
      '--d\r\nContent-Language: en\r\n\r\n--d--\r\n--a--\r\n'
    const d = parse(digest).children[0] as Node
    assert.equal(slice(digest, d.body), '--d\r\nContent-Language: en\r\n\r\n--d--\r\n')
    assert.equal(slice(digest, (d.children[0] as Node).header), 'Content-Language: en\r\n')
  })

  it('numbers parts of encapsulated messages (RFC 9051 §6.4.5)', () => {
    const inner = mixed('i', 'Subject: one\r\n\r\n1', 'Content-Type: message/rfc822\r\n\r\nSubject: deep\r\n\r\nd')
    const m = `Content-Type: message/rfc822\r\n\r\n${inner}`
    const root = parse(m)
    const sections = (n: Node): string[] => [
      n.section,
      ...n.children.flatMap(sections),
      ...(n.message ? sections(n.message) : []),
    ]
    assert.deepEqual(sections(root), ['', '1', '1.1', '1.2', '1.2.1'])
    assert.equal(root.kind, 'message')
  })

  it('parses message/rfc822 whatever its encoding, and message/global', () => {
    const m = 'Content-Type: message/rfc822\r\nContent-Transfer-Encoding: base64\r\n\r\nRnJvbQ==\r\n'
    assert.equal(slice(m, parse(m).message?.header as Node['header']), 'RnJvbQ==\r\n')
    assert.equal(parse('Content-Type: message/global\r\n\r\nSubject: g\r\n\r\nx').message?.section, '1.1')
  })

  it('defaults digest parts to message/rfc822 (RFC 2046 §5.1.5)', () => {
    const m = 'Content-Type: multipart/digest; boundary=d\r\n\r\n--d\r\n\r\nFrom: a@b\r\n\r\nm1\r\n--d--\r\n'
    const part = parse(m).children[0] as Node
    assert.equal(part.mediaType, 'message/rfc822')
    assert.equal(part.message?.section, '1.1')
  })

  it('reads an invalid Content-Type as text/plain, a bare multipart as octets', () => {
    assert.equal(parse('Content-Type: text\r\n\r\nx').mediaType, 'text/plain')
    assert.equal(parse('Content-Type: multipart\r\n\r\nx').mediaType, 'application/octet-stream')
    assert.deepEqual([...parse('Content-Type: ;x=y\r\n\r\nx').problems], ['bad-header'])
  })

  it('ignores Content-* in a message header without MIME-Version or Content-Type (RFC 2045 §4)', () => {
    assert.deepEqual(
      parse('Content-Description: d\r\nSubject: s\r\n\r\nx').mimeFields.map((f) => f.name),
      ['Subject'],
    )
    assert.equal(parse('MIME-Version: 1.0\r\nContent-Description: d\r\n\r\nx').mimeFields.length, 2)
    const part = parse(mixed('a', 'Content-Transfer-Encoding: base64\r\n\r\nx')).children[0] as Node
    assert.equal(part.encoding, 'base64')
  })
})

describe('MIME parser: broken input', () => {
  it('synthesises one empty part for a multipart without boundary or without any boundary line', () => {
    for (const m of [
      'Content-Type: multipart/mixed\r\n\r\nhello\r\n',
      'Content-Type: multipart/mixed; boundary=q\r\n\r\nhi\r\n',
    ]) {
      const root = parse(m)
      assert.equal(root.children.length, 1)
      assert.ok(root.problems.has('missing-boundary'))
      assert.equal((root.children[0] as Node).body.start, bytes(m).length)
    }
  })

  it('reports an unterminated multipart and closes everything at the end', () => {
    const m =
      'Content-Type: multipart/mixed; boundary=zz\r\n\r\n--zz\r\n\r\none\r\n--zz\r\nContent-Type: text/html\r\n\r\n<b>two</b>\r\n'
    const root = parse(m)
    assert.deepEqual([...root.problems], ['truncated'])
    assert.equal(slice(m, (root.children[1] as Node).body), '<b>two</b>\r\n')
  })

  it('skips junk header lines and notes them', () => {
    const root = parse('From: a@b\r\nthis is junk\r\n continued\r\nSubject: s\r\n\r\nbody')
    assert.deepEqual(
      root.fields.map((f) => f.name),
      ['From', 'Subject'],
    )
    assert.ok(root.problems.has('bad-header'))
  })

  it('reads dash lines that are no boundary as content', () => {
    const m = mixed('long-boundary', '\r\n--\r\n--x\r\n--long')
    assert.equal(slice(m, (parse(m).children[0] as Node).body), '--\r\n--x\r\n--long')
    assert.equal(parse('Content-Transfer-Encoding: (c)\r\nMIME-Version: 1.0\r\n\r\n--x\r\n').encoding, '7bit')
  })

  it('handles bare LF line ends', () => {
    const m = 'Content-Type: multipart/mixed; boundary=b\n\n--b\n\nx\n--b--\n'
    const root = parse(m)
    assert.equal(slice(m, (root.children[0] as Node).body), 'x')
    assert.equal(root.lines, 4)
  })

  it('stops at the depth, part and header limits', () => {
    const nested = 'Content-Type: message/rfc822\r\n\r\n'.repeat(3)
    const deep = parse(`${nested}x`, 0, { ...DEFAULT_LIMITS, maxDepth: 1 })
    assert.ok(deep.message?.problems.has('depth-limit'))
    const parts = parse(mixed('p', '\r\na', '\r\nb', '\r\nc'), 0, { ...DEFAULT_LIMITS, maxParts: 3 })
    assert.equal(parts.children.length, 2)
    assert.ok(parts.problems.has('part-limit'))
    const big = parse(`A: ${'x'.repeat(100)}\r\nB: y\r\n\r\nz`, 0, { ...DEFAULT_LIMITS, maxHeaderBytes: 50 })
    assert.deepEqual(
      big.fields.map((f) => f.name),
      ['B'],
    )
    assert.ok(big.problems.has('header-limit'))
  })
})

describe('MIME parser: streaming', () => {
  const messages = [
    mixed(
      'zz',
      'Content-Type: text/plain\r\n\r\npart one',
      'Content-Type: message/rfc822\r\n\r\nSubject: in\r\n\r\nx\r\n',
    ),
    'Content-Type: multipart/mixed; boundary=b\n\n--b\n\nx\n--b--\n',
    'Subject: x\r\n\r\nno newline',
  ]

  it('gives the same tree for every chunking', () => {
    for (const m of messages) {
      const whole = JSON.stringify(shape(m, parse(m)))
      for (let step = 1; step <= 7; step++) assert.equal(JSON.stringify(shape(m, parse(m, step))), whole)
    }
  })

  it('handles lines longer than a segment, keeping a CR with its LF', () => {
    const long = 'y'.repeat(70_000)
    const m = mixed('b', `\r\n${long}`, `\r\n${'z'.repeat(65_535)}`)
    for (const step of [0, 4096, 65_535]) {
      const root = parse(m, step)
      assert.equal((root.children[0] as Node).body.end - (root.children[0] as Node).body.start, 70_000)
      assert.equal((root.children[1] as Node).lines, 0)
    }
    const p = new MimeParser()
    p.push(bytes('Subject: s\r\n\r\n'))
    p.push(bytes(`${'z'.repeat(65_535)}\r`))
    p.push(bytes('\nnext\r\n'))
    assert.equal(p.end().lines, 2)
    const header = parse(`Subject: ${long}\r\n\r\nx`, 1000)
    assert.equal(header.fields[0]?.value.length, 70_000)
  })

  it('passes leaf body octets to the sink without the line break before a boundary', () => {
    const seen: string[] = []
    const ended: string[] = []
    const sink = {
      body: (n: Node, b: Uint8Array) => seen.push(`${n.section}:${Buffer.from(b).toString('latin1')}`),
      end: (n: Node) => ended.push(n.section),
    }
    parse(mixed('b', '\r\none\r\ntwo', '\r\nlast'), 3, undefined, sink)
    assert.equal(
      seen
        .filter((s) => s.startsWith('1:'))
        .map((s) => s.slice(2))
        .join(''),
      'one\r\ntwo',
    )
    assert.equal(
      seen
        .filter((s) => s.startsWith('2:'))
        .map((s) => s.slice(2))
        .join(''),
      'last',
    )
    assert.deepEqual(ended, ['1', '2', ''])
    const tail: string[] = []
    parse('Subject: s\r\n\r\nend\r\n', 0, undefined, {
      body: (_n, b) => tail.push(Buffer.from(b).toString()),
      end: () => {},
    })
    assert.equal(tail.join(''), 'end\r\n')
  })
})
