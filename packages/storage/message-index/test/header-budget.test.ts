import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { MimePart } from '../src/index.ts'
import { DEFAULT_LIMITS, KEPT_VALUE } from '../src/index.ts'
import { index } from './support.ts'

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name))

const STRUCTURE =
  'Content-Type: application/pdf; name="r.pdf"\r\nContent-Disposition: attachment; filename="r.pdf"\r\n' +
  'Content-Transfer-Encoding: base64\r\nContent-ID: <p@x>\r\nContent-Location: r.pdf\r\n' +
  'Content-Description: report\r\nContent-Language: en\r\nContent-MD5: Q2hlY2s=\r\n'

/** A multipart/mixed whose parts each carry `junk` before their structure fields and an `X-Part` field. */
function message(parts: number, junk: string): Buffer {
  const chunks = [
    Buffer.from('From: a@x\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n'),
  ]
  const part = Buffer.from(`--b\r\nX-Part: kept?\r\n${junk}${STRUCTURE}\r\nJVBERi0=\r\n`)
  for (let i = 0; i < parts; i++) chunks.push(part)
  chunks.push(Buffer.from('--b--\r\n'))
  return Buffer.concat(chunks)
}

const names = (p: { headers: readonly { name: string }[] } | undefined) => p?.headers.map((h) => h.name)
const STRUCTURE_NAMES = [
  'Content-Type',
  'Content-Disposition',
  'Content-Transfer-Encoding',
  'Content-ID',
  'Content-Location',
  'Content-Description',
  'Content-Language',
  'Content-MD5',
]

describe('header budget', () => {
  it('leaves the index of an ordinary multipart byte-equal', () => {
    // the fixture is the index before the header budget, as stored JSON (formatted for review)
    const stored = JSON.stringify(JSON.parse(fixture('multipart.index.json').toString()))
    assert.equal(JSON.stringify(index(fixture('multipart.eml'))), stored)
  })

  it('keeps every part header in full under the budget', () => {
    const ix = index(message(3, 'X-A: 1\r\n'))
    for (const p of ix.jmap.bodyStructure.subParts ?? [])
      assert.deepEqual(names(p), ['X-Part', 'X-A', ...STRUCTURE_NAMES])
    assert.equal(ix.root.children[0]?.headersTruncated, undefined)
    assert.equal(ix.damaged, false)
  })

  it('bounds a message of many parts with 1 MiB headers, keeping their structure fields', () => {
    const pad = `X-Pad: ${'p'.repeat(4088)}\r\n`.repeat(255)
    const ix = index(message(16, pad))
    const json = JSON.stringify(ix)
    assert.ok(json.length < 3_000_000, `index JSON is ${json.length} octets`)
    const parts = ix.jmap.bodyStructure.subParts ?? []
    assert.equal(parts.length, 16)
    // the first part fits the budget after the root; every later one keeps only its structure fields
    assert.equal(names(parts[0])?.length, 1 + 255 + STRUCTURE_NAMES.length)
    assert.equal(ix.root.children[0]?.headersTruncated, undefined)
    for (const [i, p] of parts.entries()) {
      if (i === 0) continue
      assert.deepEqual(names(p), STRUCTURE_NAMES)
      assert.deepEqual(
        [p.type, p.name, p.disposition, p.cid, p.location, p.language],
        ['application/pdf', 'r.pdf', 'attachment', 'p@x', 'r.pdf', ['en']],
      )
      const mime = ix.root.children[i] as MimePart
      assert.equal(mime.headersTruncated, true)
      assert.deepEqual(
        [mime.transferEncoding, mime.id, mime.description, mime.md5],
        ['base64', '<p@x>', 'report', 'Q2hlY2s='],
      )
    }
    assert.equal(ix.root.headersTruncated, undefined)
    assert.equal(ix.damaged, false)
    const body = ix.bodyStructure.kind === 'multipart' ? ix.bodyStructure.parts[15] : null
    assert.equal(body?.kind === 'single' && body.ext.md5, 'Q2hlY2s=')
    // a header of empty fields: the field cap applies before the octet budget
    const flood = index(message(16, 'a:\r\n'.repeat((1 << 20) / 4 - 200)))
    assert.ok(JSON.stringify(flood).length < 3_000_000)
    const counts = (flood.jmap.bodyStructure.subParts ?? []).map((p) => p.headers.length)
    // the structure fields count toward the per-part cap, ahead of the others
    assert.deepEqual(counts, [DEFAULT_LIMITS.maxFields, ...Array(15).fill(STRUCTURE_NAMES.length)])
  })

  it('bounds a message of 5,000 parts', () => {
    const bare = JSON.stringify(index(message(5000, ''))).length
    const ix = index(message(5000, `X-Pad: ${'p'.repeat(4000)}\r\n`))
    const json = JSON.stringify(ix)
    assert.ok(json.length - bare < 1_200_000, `the headers add ${json.length - bare} octets to the index JSON`)
    const parts = ix.jmap.bodyStructure.subParts ?? []
    assert.equal(parts.length, 4999)
    assert.ok(parts.filter((p) => names(p)?.includes('X-Pad')).length < 300)
    // 4,999 parts of 8 structure fields are past the field cap and its reserve: the last keep only their structure
    assert.deepEqual(names(parts.at(-1)), [])
    assert.deepEqual(
      [parts.at(-1)?.type, parts.at(-1)?.name, parts.at(-1)?.disposition],
      ['application/pdf', 'r.pdf', 'attachment'],
    )
    assert.equal(ix.root.children.at(-1)?.transferEncoding, 'base64')
  })

  it('caps the fields of a part and of a message', () => {
    const many = (n: number) => 'a: 1\r\n'.repeat(n)
    const { maxFields } = DEFAULT_LIMITS
    const one = index(message(2, many(maxFields)))
    assert.deepEqual(
      one.jmap.bodyStructure.subParts?.map((p) => p.headers.length),
      [maxFields, maxFields],
    )
    assert.deepEqual(names(one.jmap.bodyStructure.subParts?.[0])?.slice(-STRUCTURE_NAMES.length), STRUCTURE_NAMES)
    assert.equal(one.root.children[1]?.headersTruncated, true)
    // the root's 4 fields and 10 parts of 999 leave room for 6 fields of the 11th part: its structure fields take it
    const total = index(message(12, many(maxFields - 10)))
    const kept = (total.jmap.bodyStructure.subParts ?? []).map((p) => p.headers.length)
    assert.deepEqual(kept, [...Array(10).fill(maxFields - 1), STRUCTURE_NAMES.length, STRUCTURE_NAMES.length])
    assert.equal(total.root.children[9]?.headersTruncated, undefined)
    assert.equal(total.root.children[11]?.headersTruncated, true)
  })

  it('keeps the root header in full, and the envelope fields of an embedded message', () => {
    const big = `X-Big: ${'r'.repeat((1 << 20) - 120)}\r\n`
    const inner = `--b\r\nContent-Type: message/rfc822\r\n\r\nX-Inner: 1\r\nFrom: in@x\r\nSubject: inner\r\nMessage-ID: <i@x>\r\n\r\nhi\r\n--b--\r\n`
    const ix = index(
      `${big}Subject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${inner}`,
    )
    assert.deepEqual(names(ix.jmap.bodyStructure), ['X-Big', 'Subject', 'MIME-Version', 'Content-Type'])
    assert.equal(ix.envelope.subject, 's')
    const fields = index(`${'a: 1\r\n'.repeat(DEFAULT_LIMITS.maxFields + 200)}Subject: late\r\n\r\nx`)
    assert.equal(fields.jmap.bodyStructure.headers.length, DEFAULT_LIMITS.maxFields + 201)
    assert.equal(fields.root.headersTruncated, undefined)
    assert.equal(ix.root.children[0]?.headersTruncated, undefined)
    const embedded = ix.root.children[0]?.message as MimePart
    assert.equal(embedded.headersTruncated, true)
    const body = ix.bodyStructure.kind === 'multipart' ? ix.bodyStructure.parts[0] : null
    const env = body?.kind === 'single' ? body.message?.envelope : null
    assert.deepEqual([env?.subject, env?.messageId, env?.from?.[0]?.host], ['inner', '<i@x>', 'x'])
  })
})

describe('always-kept fields', () => {
  /** Octets of the header fields an index stores for its parts (JMAP part headers). */
  const keptOctets = (ix: ReturnType<typeof index>) =>
    (ix.jmap.bodyStructure.subParts ?? []).reduce(
      (n, p) => n + p.headers.reduce((m, h) => m + h.name.length + h.value.length, 0),
      0,
    )
  const multipart = (parts: readonly string[]) =>
    Buffer.from(
      `From: a@x\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${parts
        .map((h) => `--b\r\n${h}\r\nx\r\n`)
        .join('')}--b--\r\n`,
      'latin1',
    )

  it('cuts a kept field to 8 KiB and flags the part', () => {
    const fold = (n: number) => ` ${'d'.repeat(1000)}\r\n`.repeat(n)
    const ix = index(multipart(Array(8).fill(`Content-Description: d\r\n${fold(256)}Content-Type: text/plain\r\n`)))
    const parts = ix.root.children
    for (const p of parts) {
      assert.equal(p.headersTruncated, true)
      assert.ok((p.description?.length ?? 0) <= KEPT_VALUE, `description of ${p.description?.length} octets`)
    }
    assert.ok(keptOctets(ix) <= 8 * (KEPT_VALUE + 64), `${keptOctets(ix)} octets of part headers kept`)
    assert.ok(JSON.stringify(ix).length < 400_000, `index JSON is ${JSON.stringify(ix).length} octets`)
  })

  it('reads the structure from the whole field before cutting it', () => {
    const pad = `x-pad="${'p'.repeat(20_000)}"`
    const ix = index(
      multipart([
        `Content-Type: text/plain; ${pad}; charset=iso-8859-1; name="n.txt"\r\n` +
          `Content-Disposition: attachment; ${pad}; filename="f.txt"\r\nContent-Transfer-Encoding: base64\r\n`,
        `Content-Type: multipart/alternative; ${pad}; boundary=inner\r\n`,
      ]),
    )
    const [leaf, alt] = ix.root.children as [MimePart, MimePart]
    assert.deepEqual(leaf.contentType.params, { charset: 'iso-8859-1', name: 'n.txt' })
    assert.deepEqual(leaf.disposition, { type: 'attachment', params: { filename: 'f.txt' } })
    assert.equal(leaf.transferEncoding, 'base64')
    assert.equal(leaf.headersTruncated, true)
    assert.deepEqual(alt.contentType.params, { boundary: 'inner' })
    const jmap = ix.jmap.bodyStructure.subParts?.[0]
    assert.deepEqual([jmap?.name, jmap?.charset, jmap?.disposition], ['f.txt', 'iso-8859-1', 'attachment'])
    assert.deepEqual(ix.text.attachmentNames, ['f.txt'])
    // an RFC 2231 file name of 4 KiB takes 12 KiB of header: the field is cut, the name is whole
    const name = 'é'.repeat(2048)
    const sections = (encodeURIComponent(name).match(/.{1,60}/g) ?? []).map(
      (c, i) => `\tfilename*${i}*=${i ? '' : "utf-8''"}${c}`,
    )
    const long = index(
      multipart([`Content-Type: application/pdf\r\nContent-Disposition: attachment;\r\n${sections.join(';\r\n')}\r\n`]),
    )
    assert.equal(long.jmap.bodyStructure.subParts?.[0]?.name, name)
    assert.equal(long.root.children[0]?.headersTruncated, true)
  })

  it('keeps the first of each repeated parameter the index reads, charged to the budget', () => {
    // about 62,000 `filename=` parameters fill one part header (a header is read to 1 MiB)
    const flood = `Content-Disposition: attachment${' ;filename=f.txt;filename=g.txt\r\n'.repeat(31_000)}`
    const parts = Array(6).fill(`Content-Type: text/plain\r\n${flood}`)
    // a small budget, so most parts are past the reserve and keep only their structure
    const ix = index(multipart(parts), { maxHeaderTotal: 32 * 1024 })
    const params = (ix.bodyStructure.kind === 'multipart' ? ix.bodyStructure.parts : []).map((p) =>
      p.kind === 'single' ? (p.ext.disposition?.params.length ?? 0) : -1,
    )
    assert.deepEqual(params, Array(6).fill(1))
    for (const p of ix.root.children)
      assert.deepEqual(p.disposition, { type: 'attachment', params: { filename: 'f.txt' } })
    assert.ok(JSON.stringify(ix).length < 60_000, `index JSON is ${JSON.stringify(ix).length} octets`)
    // the structure a part past the reserve keeps is charged: the next header no longer fits what it left
    const name = 'n'.repeat(4000)
    const dropped = `Content-Type: text/plain\r\nContent-Disposition: attachment; filename="${name}"\r\n`
    const root = 'From: a@x\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n'
    const total = 1000
    const room = total - root.length - 'Content-Type: text/plain\r\n'.length
    const late = `X-Late: ${'l'.repeat(room - 'X-Late: \r\n'.length - 100)}\r\n`
    const charged = index(multipart([dropped, late]), { maxHeaderTotal: total })
    assert.equal(charged.root.children[0]?.disposition?.params.filename, name.slice(0, 255))
    assert.equal(charged.root.children[1]?.headersTruncated, true)
    // RFC 2231 sections of a repeated parameter: only the first is merged
    const sections = index(
      multipart([
        "Content-Type: application/pdf\r\nContent-Disposition: attachment; filename*0*=utf-8''a%C3%A9; filename*1=b; filename*0=zz\r\n",
      ]),
    )
    assert.equal(sections.root.children[0]?.disposition?.params.filename, 'aéb')
  })

  it('counts kept fields toward the octet budget and the field cap', () => {
    const v = 'v'.repeat(1200)
    const kept = [
      'Content-Description',
      'Content-ID',
      'Content-Location',
      'Content-Language',
      'Content-MD5',
      'Content-Disposition',
      'Content-Transfer-Encoding',
    ]
    const part = `${kept.map((n) => `${n}: ${v}\r\n`).join('')}Content-Type: text/plain; x=${v}\r\n`
    const ix = index(multipart(Array(2000).fill(part)))
    // a header over the budget keeps its structure fields from a reserve the size of the budget
    assert.ok(keptOctets(ix) <= 2 * DEFAULT_LIMITS.maxHeaderTotal, `${keptOctets(ix)} octets of part headers kept`)
    const fields = (ix.jmap.bodyStructure.subParts ?? []).reduce((n, p) => n + p.headers.length, 0)
    assert.ok(fields <= 2 * DEFAULT_LIMITS.maxFieldsTotal, `${fields} part header fields kept`)
    // the index holds the kept fields about three times (JMAP headers, MimePart, BODYSTRUCTURE), each part's structure once
    assert.ok(JSON.stringify(ix).length < 12_000_000, `index JSON is ${JSON.stringify(ix).length} octets`)
    const last = ix.root.children.at(-1) as MimePart
    // past the reserve the part keeps its parsed structure, each value bounded
    assert.deepEqual(
      [last.contentType.type, last.contentType.params, last.transferEncoding, last.headersTruncated],
      ['text', {}, v.slice(0, 255), true],
    )
    const structure = ix.bodyStructure.kind === 'multipart' ? ix.bodyStructure.parts.at(-1) : null
    assert.equal(structure?.kind === 'single' && structure.encoding, v.slice(0, 255))
    const empty = index(multipart(['Content-Type: text/plain\r\nContent-Transfer-Encoding: (none)\r\n']))
    const single = empty.bodyStructure.kind === 'multipart' ? empty.bodyStructure.parts[0] : null
    assert.equal(single?.kind === 'single' && single.encoding, '7bit')
    const many = index(multipart(Array(2000).fill('Content-Type: text/plain\r\nContent-ID: <c>\r\n')))
    const counts = (many.jmap.bodyStructure.subParts ?? []).reduce((n, p) => n + p.headers.length, 0)
    assert.ok(counts <= 2 * DEFAULT_LIMITS.maxFieldsTotal, `${counts} part header fields kept`)
  })
})
