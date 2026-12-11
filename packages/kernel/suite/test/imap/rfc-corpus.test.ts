import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { canonical } from '../../../../../conformance/imap/canonical.ts'
import { parseResponse } from '../../../../../conformance/imap/responses.ts'
import { createEncoder } from '../../src/imap/encoder/index.ts'
import { toJson } from './support/json.ts'
import { isError, parseText } from './support/parse.ts'

/**
 * The RFC example corpus (08 §8): every client example parses to its golden AST, every server example survives
 * parse → encode unchanged up to canonical form, except the documented entries in expected.json.
 * Regenerate after a reviewed parser change: IMAP_CORPUS_UPDATE=1 node --test packages/kernel/suite/test/imap/rfc-corpus.test.ts
 */
const dir = path.join(import.meta.dirname, '../../../../../conformance/imap/corpus')
const corpus: { id: string; rfc: number; side: 'C' | 'S'; text: string }[] = JSON.parse(
  fs.readFileSync(path.join(dir, 'rfc.json'), 'utf8'),
)
const expected: { entries: Record<string, { category: string }>; categories: Record<string, string> } = JSON.parse(
  fs.readFileSync(path.join(dir, 'expected.json'), 'utf8'),
)
const goldenFile = path.join(dir, 'rfc-commands.golden.json')
const update = process.env.IMAP_CORPUS_UPDATE === '1'
const golden: Record<string, unknown> = update ? {} : JSON.parse(fs.readFileSync(goldenFile, 'utf8'))
const encoder = createEncoder()

function commandPasses(e: (typeof corpus)[number]): { ok: boolean; ast: unknown } {
  const r = parseText(e.text, { utf8Accept: e.rfc === 9755 })
  return { ok: !isError(r), ast: toJson(r) }
}

function responsePasses(e: (typeof corpus)[number]): boolean {
  try {
    const utf8 = e.rfc === 9755 || /[^\x20-\x7e]/.test(e.text.replaceAll('\r\n', ''))
    const r = parseResponse(`${e.text}\r\n`, utf8)
    const out = Buffer.concat(encoder.encode(r, { utf8, maxQuoted: 4096, rev2: true }) as Uint8Array[])
    return isDeepStrictEqual(canonical(out), canonical(`${e.text}\r\n`))
  } catch {
    return false
  }
}

describe('RFC example corpus', () => {
  test('every documented exception names a known category', () => {
    for (const [id, { category }] of Object.entries(expected.entries))
      assert.ok(expected.categories[category], `${id}: unknown category ${category}`)
  })

  test('client examples parse to their golden AST', () => {
    let passed = 0
    for (const e of corpus.filter((x) => x.side === 'C')) {
      const { ok, ast } = commandPasses(e)
      if (expected.entries[e.id]) {
        assert.equal(ok, false, `${e.id} now parses: remove it from expected.json`)
        continue
      }
      assert.ok(ok, `${e.id}: ${JSON.stringify(ast)} for ${JSON.stringify(e.text)}`)
      if (update) golden[e.id] = ast
      else assert.deepEqual(ast, golden[e.id], e.id)
      passed++
    }
    if (update) fs.writeFileSync(goldenFile, `${JSON.stringify(golden, null, 1)}\n`)
    assert.ok(passed > 600)
  })

  test('server examples round-trip through the encoder', () => {
    let passed = 0
    for (const e of corpus.filter((x) => x.side === 'S')) {
      const ok = responsePasses(e)
      if (expected.entries[e.id]) assert.equal(ok, false, `${e.id} now round-trips: remove it from expected.json`)
      else {
        assert.ok(ok, `${e.id}: ${JSON.stringify(e.text)}`)
        passed++
      }
    }
    assert.ok(passed > 1600)
  })
})
