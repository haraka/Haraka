import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { csvField, parseCsv } from '../../src/suppression/csv.ts'

describe('CSV', () => {
  it('parses quoted fields, doubled quotes, and every line ending', () => {
    assert.deepEqual(
      parseCsv('a,"b ""q"", c"\rd,e\r\n\r\n,\nlast').map((r) => r.fields),
      [['a', 'b "q", c'], ['d', 'e'], ['last']],
    )
  })
  it('numbers each record by the line it starts on, counting blank lines and quoted line breaks', () => {
    assert.deepEqual(
      parseCsv('a\n\n"b\nc"\r\nd\re').map((r) => [r.line, r.fields[0]]),
      [
        [1, 'a'],
        [3, 'b\nc'],
        [5, 'd'],
        [6, 'e'],
      ],
    )
  })
  it('quotes what needs it and defuses formulas', () => {
    assert.deepEqual(['plain', 'a,b', '=1+1', '-x', '@SUM'].map(csvField), ['plain', '"a,b"', "'=1+1", "'-x", "'@SUM"])
  })
})
