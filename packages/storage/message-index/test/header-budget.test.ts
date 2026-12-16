import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import type { MimePart } from '../src/index.ts'
import { DEFAULT_LIMITS } from '../src/index.ts'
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
    assert.deepEqual(counts, [
      DEFAULT_LIMITS.maxFields + STRUCTURE_NAMES.length,
      ...Array(15).fill(STRUCTURE_NAMES.length),
    ])
  })

  it('bounds a message of 5,000 parts', () => {
    const bare = JSON.stringify(index(message(5000, ''))).length
    const ix = index(message(5000, `X-Pad: ${'p'.repeat(4000)}\r\n`))
    const json = JSON.stringify(ix)
    assert.ok(json.length - bare < 1_200_000, `the headers add ${json.length - bare} octets to the index JSON`)
    const parts = ix.jmap.bodyStructure.subParts ?? []
    assert.equal(parts.length, 4999)
    assert.ok(parts.filter((p) => names(p)?.includes('X-Pad')).length < 300)
    assert.deepEqual(names(parts.at(-1)), STRUCTURE_NAMES)
  })

  it('caps the fields of a part and of a message', () => {
    const many = (n: number) => 'a: 1\r\n'.repeat(n)
    const { maxFields } = DEFAULT_LIMITS
    const one = index(message(2, many(maxFields)))
    assert.deepEqual(
      one.jmap.bodyStructure.subParts?.map((p) => p.headers.length),
      [maxFields + STRUCTURE_NAMES.length, maxFields + STRUCTURE_NAMES.length],
    )
    assert.deepEqual(names(one.jmap.bodyStructure.subParts?.[0])?.slice(maxFields), STRUCTURE_NAMES)
    assert.equal(one.root.children[1]?.headersTruncated, true)
    // the root's 4 fields and 10 parts of 999 leave room for 6 fields of the 11th part
    const total = index(message(12, many(maxFields - 10)))
    const kept = (total.jmap.bodyStructure.subParts ?? []).map((p) => p.headers.length)
    assert.deepEqual(kept, [...Array(10).fill(maxFields - 1), 6 + STRUCTURE_NAMES.length, STRUCTURE_NAMES.length])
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
