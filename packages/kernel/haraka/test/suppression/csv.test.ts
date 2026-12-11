import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { csvField, parseCsv } from '../../src/suppression/csv.ts'

describe('CSV', () => {
  it('parses quoted fields, doubled quotes, and every line ending', () => {
    assert.deepEqual(parseCsv('a,"b ""q"", c"\rd,e\r\n\r\n,\nlast'), [['a', 'b "q", c'], ['d', 'e'], ['last']])
  })
  it('quotes what needs it and defuses formulas', () => {
    assert.deepEqual(['plain', 'a,b', '=1+1', '-x', '@SUM'].map(csvField), ['plain', '"a,b"', "'=1+1", "'-x", "'@SUM"])
  })
})
