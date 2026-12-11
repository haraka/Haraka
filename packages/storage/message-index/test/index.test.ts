import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BlobId } from '../src/index.ts'
import { messageIndexer, sectionRange, TEXT_LIMITS } from '../src/index.ts'
import type { ByteRange, MimePart } from '../src/index.ts'
import { dateZone, parseDate } from '../src/date.ts'
import { decodeText, htmlToText, preview } from '../src/text.ts'
import { bytes, index, slice } from './support.ts'

const alt =
  'From: =?utf-8?q?J=C3=B6rg?= <j@x>\r\nReferences: <r@x>\r\nTo: t@x\r\nCc: c@x\r\nBcc: b@x\r\nSubject: =?utf-8?q?Gr=C3=BC=C3=9Fe?=\r\nMIME-Version: 1.0\r\n' +
  'Content-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: multipart/alternative; boundary=a\r\n\r\n' +
  '--a\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\nContent-Language: de\r\n\r\nHall=F6chen   Welt\r\n' +
  '--a\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><head><style>x{}</style></head><p>Hall&#246; &#x57;&#101;lt &bogus; &#0;</p><!-- c --></html>\r\n--a--\r\n' +
  '--m\r\nContent-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename*=utf-8\'\'%E2%82%AC.pdf\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <cid@x>\r\n\r\nJVBERi0=\r\n' +
  '--m\r\nContent-Type: image/png\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\n!!bad!!\r\n' +
  '--m\r\nContent-Type: message/rfc822\r\n\r\nSubject: inner\r\n\r\ninner text\r\n--m--\r\n'

describe('MessageIndex', () => {
  const ix = index(alt, {}, 99)

  it('records size, ranges, structure and damage', () => {
    assert.equal(ix.size, bytes(alt).length)
    assert.equal(ix.blob, 'b1')
    assert.equal(ix.version, 1)
    assert.equal(slice(alt, ix.header).endsWith('boundary=m\r\n\r\n'), true)
    assert.equal(ix.root.children.length, 4)
    assert.equal(ix.root.children[2]?.problems.includes('bad-encoding'), true)
    assert.equal(ix.damaged, true)
    assert.equal(index('Subject: fine\r\n\r\nx').damaged, false)
    assert.equal(ix.bodyStructure.kind, 'multipart')
    assert.equal(ix.envelope.subject, '=?utf-8?q?Gr=C3=BC=C3=9Fe?=')
    assert.deepEqual(ix.charsets, ['iso-8859-1', 'utf-8'])
  })

  it('splits JMAP text, html and attachments (RFC 8621 §4.1.4)', () => {
    // the inline image goes into both bodies, as the RFC's algorithm has it
    assert.deepEqual(ix.jmap.textBody, ['1.1', '3'])
    assert.deepEqual(ix.jmap.htmlBody, ['1.2', '3'])
    assert.deepEqual(ix.jmap.attachments, ['2', '4'])
    const pdf = ix.jmap.bodyStructure.subParts?.[1]
    assert.deepEqual(
      [pdf?.partId, pdf?.blobId, pdf?.name, pdf?.type, pdf?.charset, pdf?.disposition, pdf?.cid, pdf?.size],
      ['2', 'b1:2', '€.pdf', 'application/pdf', null, 'attachment', 'cid@x', 5],
    )
    const root = ix.jmap.bodyStructure
    assert.deepEqual([root.partId, root.blobId, root.type, root.subParts?.length], [null, null, 'multipart/mixed', 4])
    assert.equal(root.headers[0]?.value, ' =?utf-8?q?J=C3=B6rg?= <j@x>')
    assert.equal(ix.hasAttachment, true)
    assert.deepEqual(
      root.subParts?.[0]?.subParts?.map((p) => [p.charset, p.language]),
      [
        ['iso-8859-1', ['de']],
        ['utf-8', null],
      ],
    )
  })

  it('makes a preview and the search text', () => {
    assert.equal(ix.preview, 'Hallöchen Welt')
    assert.equal(ix.text.subject, 'Grüße')
    assert.equal(ix.text.from, 'Jörg <j@x>\nJörg <j@x>')
    assert.deepEqual([ix.text.to, ix.text.cc, ix.text.bcc], ['t@x\n<t@x>', 'c@x\n<c@x>', 'b@x\n<b@x>'])
    assert.equal(ix.text.body.includes('Hallö Welt'), true)
    assert.deepEqual(ix.text.attachmentNames, ['€.pdf'])
    assert.deepEqual(ix.text.languages, ['de'])
    assert.equal(ix.text.truncated, false)
    assert.equal(ix.text.headers.find((h) => h.name === 'Subject')?.value, 'Grüße')
    assert.equal(ix.sort.arrival, 99)
    assert.deepEqual(ix.thread.references, ['<r@x>'])
    assert.equal(ix.thread.baseSubject, 'GRÜßE'.normalize('NFKD'))
  })

  it('handles a message without text parts', () => {
    const none = index('Content-Type: image/gif\r\nContent-Transfer-Encoding: base64\r\n\r\nR0lG\r\n')
    assert.equal(none.preview, null)
    assert.deepEqual(none.jmap.textBody, ['1'])
    assert.equal(none.jmap.bodyStructure.partId, '1')
    const html = index('Content-Type: text/html\r\n\r\n<b>bold</b>')
    assert.equal(html.preview, 'bold')
    assert.equal(index('Content-Type: image/png\r\nContent-Disposition: inline\r\n\r\nx').hasAttachment, false)
    const odd = index('Content-Type: text/plain\r\nContent-Language: (c)\r\nContent-Disposition: ;x=y\r\n\r\nx').root
    assert.deepEqual([odd.language, odd.disposition], [null, null])
    const deep = index('Content-Type: message/rfc822\r\n\r\nSubject: s\r\n\r\nx', { maxDepth: 0 }).bodyStructure
    assert.equal(deep.kind === 'single' && deep.message?.envelope.subject, null)
  })

  it('caps the kept text and says so', () => {
    const big = index(`Subject: s\r\n\r\n${'a'.repeat(TEXT_LIMITS.perPart + 10)}`)
    assert.equal(big.text.truncated, true)
    assert.equal(big.text.body.length, TEXT_LIMITS.perPart)
    assert.equal(big.preview?.length, 256)
    const parts = Array.from({ length: 6 }, () => `\r\n\r\n${'b'.repeat(TEXT_LIMITS.perPart)}`)
    const many = index(
      `Content-Type: multipart/mixed; boundary=z\r\n\r\n${parts.map((p) => `--z${p}\r\n`).join('')}--z--\r\n`,
    )
    assert.equal(many.text.truncated, true)
  })

  it('follows the RFC 8621 algorithm through related and nested alternatives', () => {
    const m =
      'Content-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nplain\r\n' +
      '--a\r\nContent-Type: multipart/related; boundary=r\r\n\r\n--r\r\nContent-Type: text/html\r\n\r\n<p>h</p>\r\n' +
      '--r\r\nContent-Type: image/png\r\n\r\npng\r\n--r\r\nContent-Type: text/plain; name=n.txt\r\n\r\nt\r\n--r--\r\n' +
      '--a\r\nContent-Type: application/x\r\n\r\nx\r\n--a--\r\n'
    const j = index(m).jmap
    assert.deepEqual([j.textBody, j.htmlBody, j.attachments], [['1'], ['2.1'], ['2.2', '2.3', '3']])
    const onlyHtml = index(
      'Content-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/html\r\n\r\nh\r\n--a--\r\n',
    ).jmap
    assert.deepEqual([onlyHtml.textBody, onlyHtml.htmlBody], [['1'], ['1']])
    const onlyText = index(
      'Content-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: text/plain\r\n\r\nh\r\n--a--\r\n',
    ).jmap
    assert.deepEqual([onlyText.textBody, onlyText.htmlBody], [['1'], ['1']])
    const mixed = index(
      'Content-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\nContent-Type: multipart/alternative; boundary=b\r\n\r\n' +
        '--b\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n--c\r\nContent-Type: text/plain\r\n\r\nt\r\n--c\r\nContent-Type: image/gif\r\n\r\ng\r\n--c--\r\n' +
        '--b\r\nContent-Type: text/html\r\n\r\nh\r\n--b--\r\n--a\r\nContent-Type: text/plain; name=x.txt\r\n\r\natt\r\n--a--\r\n',
    ).jmap
    assert.deepEqual([mixed.textBody, mixed.htmlBody, mixed.attachments], [['1.1.1', '1.1.2'], ['1.2'], ['1.1.2', '2']])
    const nested = index(
      'Content-Type: multipart/alternative; boundary=a\r\n\r\n--a\r\nContent-Type: image/png\r\n\r\np\r\n' +
        '--a\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nt\r\n' +
        '--b\r\nContent-Type: multipart/related; boundary=c\r\n\r\n--c\r\nContent-Type: text/plain\r\n\r\nu\r\n--c--\r\n--b--\r\n' +
        '--a\r\nContent-Type: multipart/mixed; boundary=d\r\n\r\n--d\r\nContent-Type: text/html\r\n\r\nh\r\n' +
        '--d\r\nContent-Type: multipart/mixed; boundary=e\r\n\r\n--e\r\nContent-Type: text/html\r\n\r\ni\r\n--e--\r\n--d--\r\n--a--\r\n',
    ).jmap
    assert.deepEqual(
      [nested.textBody, nested.htmlBody, nested.attachments],
      [['2.1', '2.2.1'], ['3.1', '3.2.1'], ['1']],
    )
  })
})

describe('text helpers', () => {
  it('reads us-ascii that is really UTF-8, and windows-1252 otherwise', () => {
    assert.equal(decodeText(Buffer.from('ä', 'utf8'), undefined), 'ä')
    assert.equal(decodeText(Buffer.from([0x80]), 'ascii'), '€')
    assert.equal(decodeText(Buffer.from([0xe4]), 'ISO-8859-1'), 'ä')
    assert.equal(htmlToText('<script>x</script>a&amp;b&#99999999;<br>c'), ' a&b&#99999999;\nc')
    assert.equal(preview('  a \n\t b  '), 'a b')
  })

  it('reads HTML in one forward scan: unclosed tags, comments and hidden elements', () => {
    assert.equal(htmlToText('a<!-- x -->b<!-- open'), 'a b ')
    assert.equal(htmlToText('<HEAD><title>t</title></head ><P class=x>p<H1>h</h1><h10>q<br/>x'), ' \np\nh\n q\nx')
    assert.equal(htmlToText('<style>never closed <b>x</b>'), ' ')
    assert.equal(htmlToText('<script>a</scriptx></script\t>b'), ' b')
    assert.equal(htmlToText('a < b <i>c'), 'a  c')
    assert.equal(htmlToText('x <unclosed'), 'x <unclosed')
    // quadratic before (each '<' scanned to the end): minutes for a 1 MiB text part
    const big = '<p '.repeat(1 << 18)
    assert.equal(htmlToText(big), big)
    assert.equal(htmlToText(`<${'<'.repeat(1 << 20)}>`), ' ')
  })
})

describe('dates', () => {
  it('reads the zone a date was written in', () => {
    assert.equal(dateZone('Tue, 1 Apr 1997 09:06:31 -0800 (PST)'), -480)
    assert.equal(dateZone('Tue, 1 Apr 1997 09:06:31 EST'), -300)
    assert.equal(dateZone('Sat, 24 Mar 2007 23:00:00 GMT'), 0)
    assert.equal(dateZone('Tue, 1 Apr 1997 09:06:31 XYZ'), null)
    assert.equal(dateZone('Tue, 1 Apr 1997 09:06:31'), null)
    assert.equal(dateZone('1997'), null)
  })

  it('folds whitespace runs before matching, so long runs cost linear time', () => {
    const ws = ' \t'.repeat(1 << 16)
    assert.equal(parseDate(`Tue,${ws}1${ws}Apr${ws}1997${ws}09${ws}:${ws}06 +0000`), Date.UTC(1997, 3, 1, 9, 6))
    assert.equal(parseDate(`1${ws}${ws}x`), null)
  })
})

describe('sections (RFC 9051 §6.4.5)', () => {
  const m =
    'Subject: top\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\npre\r\n--b\r\nContent-Type: text/plain\r\n\r\none\r\n' +
    '--b\r\nContent-Type: message/rfc822\r\n\r\nSubject: inner\r\n\r\ninner body\r\n--b--\r\n'
  const root = index(m).root
  const get = (spec: string) => {
    const r = sectionRange(root, spec)
    return r && slice(m, r)
  }

  it('resolves numbered parts, MIME, HEADER and TEXT', () => {
    assert.equal(get(''), m)
    assert.equal(get('HEADER'), 'Subject: top\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n')
    assert.equal(get('header.fields'), get('HEADER'))
    assert.equal(get('TEXT')?.startsWith('pre\r\n'), true)
    assert.equal(get('1'), 'one')
    assert.equal(get('1.MIME'), 'Content-Type: text/plain\r\n\r\n')
    assert.equal(get('2'), 'Subject: inner\r\n\r\ninner body')
    assert.equal(get('2.HEADER'), 'Subject: inner\r\n\r\n')
    assert.equal(get('2.TEXT'), 'inner body')
    assert.equal(get('2.1'), 'inner body')
    assert.equal(get('2.1.MIME'), 'Subject: inner\r\n\r\n')
  })

  it('is null for parts and suffixes that do not exist', () => {
    for (const spec of ['3', '1.1', '1.HEADER', '1.TEXT', 'MIME', 'BOGUS', '0', '2.2'])
      assert.equal(get(spec), null, spec)
    const single = index('Subject: s\r\n\r\nbody').root
    assert.equal(slice('Subject: s\r\n\r\nbody', sectionRange(single, '1') as ByteRange), 'body')
    assert.equal(sectionRange(single, '2'), null)
    const nested =
      'Content-Type: message/rfc822\r\n\r\nContent-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\ndeep\r\n--x--\r\n'
    assert.equal(slice(nested, sectionRange(index(nested).root, '1.1') as ByteRange), 'deep')
  })
})

describe('MessageIndexer', () => {
  const source = (text: string) => {
    const b = bytes(text)
    return (range: ByteRange) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = range.start; i < range.end; i += 5) c.enqueue(b.subarray(i, Math.min(i + 5, range.end)))
          c.close()
        },
      })
  }
  const text = async (s: ReadableStream<Uint8Array>) => {
    const out: Uint8Array[] = []
    for await (const c of s) out.push(c)
    return Buffer.concat(out).toString('latin1')
  }

  it('builds the same tree lazily and decodes parts', async () => {
    const m = 'Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8g\r\nd29ybGQ=\r\n'
    const tree = await messageIndexer.tree(source(m), bytes(m).length)
    assert.deepEqual(tree.root, index(m).root)
    assert.equal(await text(tree.decoded(tree.root as MimePart)), 'hello world')
    assert.equal(await text(tree.raw({ start: 0, end: 12 })), 'Content-Type')
    const b = messageIndexer.builder({ maxParts: 2 })
    b.push(bytes(m))
    assert.equal(b.end({ blob: 'x' as BlobId, internalDate: 1 }).preview, 'hello world')
  })

  it('stops when the signal aborts', async () => {
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(messageIndexer.tree(source('Subject: s\r\n\r\nx'), 15, ac.signal), { name: 'AbortError' })
  })

  it('searches the text of embedded messages too', () => {
    const b = messageIndexer.builder()
    b.push(Buffer.from('Subject: nested\r\nContent-Type: message/rfc822\r\n\r\nSubject: inner\r\n\r\nzebra text\r\n'))
    assert.match(b.end({ blob: 'x' as never, internalDate: 0 }).text.body, /zebra text/)
  })

  it('indexes group syntax and bare addresses for address search', () => {
    const b = messageIndexer.builder()
    b.push(Buffer.from('From: "Ann" <a@x>\r\nTo: team: b@x, c@x;\r\nCc: =?utf-8?q?J=C3=B6rg?= <j@x>\r\n\r\nx\r\n'))
    const t = b.end({ blob: 'x' as never, internalDate: 0 }).text
    assert.equal(t.to, 'team: b@x, c@x;\n<b@x>\n<c@x>')
    assert.equal(t.cc, 'Jörg <j@x>\nJörg <j@x>')
    assert.equal(t.bcc, '')
  })

  it('preview stops at 256 codepoints across whitespace and surrogate pairs without trailing space', async () => {
    const { preview } = await import('../src/text.ts')
    // Space right at codepoint 256 boundary (255 chars + space + more text -> matches slice(0, 256))
    const exactSpace = `${'a'.repeat(255)}   bcd`
    assert.equal(preview(exactSpace), `${'a'.repeat(255)} `)
    // Trailing whitespace after 255 chars does NOT append a space (matches .trim())
    assert.equal(preview(`${'a'.repeat(255)}   `), 'a'.repeat(255))
    // Surrogate pairs count as 1 codepoint each
    assert.equal([...preview(`  ${'😀'.repeat(300)}`)].length, 256)
  })
})
