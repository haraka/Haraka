import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { parseResponse } from '../../../../../conformance/imap/responses.ts'
import { createEncoder } from '../../src/imap/encoder/index.ts'
import type { Response } from '../../src/imap/responses.ts'
import { response } from './support/arbitraries.ts'
import { toJson } from './support/json.ts'

const encoder = createEncoder()
/** Fixed so coverage is reproducible; the long fuzz run (conformance/imap/fuzz.ts) varies it. */
const seed = Number(process.env.FC_SEED ?? 20261128)
const wire = (r: Response, utf8: boolean) =>
  Buffer.concat(encoder.encode(r, { utf8, maxQuoted: 64, rev2: true }) as Uint8Array[])

test('encoder round trip: parse(encode(x)) = x (08 §8)', () => {
  fc.assert(
    fc.property(response, fc.boolean(), (r, utf8) => {
      const bytes = wire(r, utf8)
      assert.deepEqual(toJson(parseResponse(bytes, utf8)), toJson(r), bytes.toString('latin1'))
    }),
    { numRuns: 2000, seed },
  )
})

test('encoder round trip: encode(parse(y)) = y for encoder output', () => {
  fc.assert(
    fc.property(response, fc.boolean(), (r, utf8) => {
      const bytes = wire(r, utf8)
      assert.deepEqual(wire(parseResponse(bytes, utf8), utf8), bytes)
    }),
    { numRuns: 1000, seed },
  )
})
