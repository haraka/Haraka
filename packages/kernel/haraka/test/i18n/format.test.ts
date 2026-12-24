import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  collator,
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatList,
  formatNumber,
  formatPercent,
  formatRelative,
  formatTime,
  parseBytes,
  parseNumber,
} from '#i18n'

const NBSP = '\u00a0'
const WHEN = '2026-12-24T15:05:00Z'

describe('formatBytes', () => {
  it('writes bytes and binary steps in English the way the webmail did', () => {
    assert.deepEqual(
      [0, 1023, 1024, 1536, 10 * 1024, 1500 * 1024, 5 * 1024 ** 3, 3 * 1024 ** 4].map((n) => formatBytes('en', n)),
      ['0 B', '1023 B', '1.0 KB', '1.5 KB', '10 KB', '1.5 MB', '5.0 GB', '3.0 TB'],
    )
  })

  it('writes octets with a decimal comma and a non-breaking space in fr-CA', () => {
    assert.deepEqual(
      [0, 1023, 1024, 1536, 10 * 1024 * 1024, 5 * 1024 ** 3, 3 * 1024 ** 4].map((n) => formatBytes('fr-CA', n)),
      [`0${NBSP}o`, `1023${NBSP}o`, `1,0${NBSP}Ko`, `1,5${NBSP}Ko`, `10${NBSP}Mo`, `5,0${NBSP}Go`, `3,0${NBSP}To`],
    )
  })

  it('reads the units of the pseudo-locale as English', () => {
    assert.equal(formatBytes('en-XA', 2048), '2.0 KB')
  })
})

describe('parseNumber', () => {
  it('reads a decimal comma and a decimal point', () => {
    assert.equal(parseNumber('fr-CA', '1,5'), 1.5)
    assert.equal(parseNumber('en', '1.5'), 1.5)
    assert.equal(parseNumber('fr-CA', '1.5'), 1.5)
    assert.equal(parseNumber('en', '1,5'), 1.5)
    assert.equal(parseNumber('fr-CA', ',5'), 0.5)
    assert.equal(parseNumber('fr-CA', '5,'), 5)
  })

  it('reads digit groups of spaces, no-break spaces, apostrophes and repeated separators', () => {
    assert.equal(parseNumber('fr-CA', `1${NBSP}234,5`), 1234.5)
    assert.equal(parseNumber('fr-CA', '1\u202f234'), 1234)
    assert.equal(parseNumber('en', "1'234"), 1234)
    assert.equal(parseNumber('en', '1\u2019234.5'), 1234.5)
    assert.equal(parseNumber('en', '1,234,567'), 1234567)
    assert.equal(parseNumber('fr-CA', '1.234.567'), 1234567)
    assert.equal(parseNumber('fr-CA', '1.234,5'), 1234.5)
    assert.equal(parseNumber('en', '1,234.5'), 1234.5)
  })

  it('lets the locale decide a lone comma before three digits', () => {
    assert.equal(parseNumber('en', '1,234'), 1234)
    assert.equal(parseNumber('fr-CA', '1,234'), 1.234)
  })

  it('reads signs and refuses anything else', () => {
    assert.equal(parseNumber('en', '-3'), -3)
    assert.equal(parseNumber('en', '\u22123,5'), -3.5)
    assert.equal(parseNumber('en', '+4'), 4)
    for (const bad of [
      '',
      ' ',
      'abc',
      '1a',
      '.',
      ',',
      '1.2.3',
      '12.5.3',
      '1,2,3',
      '1,23,456',
      '1.234,5,6',
      '1.2,3.4',
      '--1',
    ])
      assert.ok(Number.isNaN(parseNumber('en', bad)), bad)
  })
})

describe('parseBytes', () => {
  it('reads both spellings of every unit and a decimal comma', () => {
    assert.equal(parseBytes('fr-CA', '1,5 Mo'), 1572864)
    assert.equal(parseBytes('en', '1.5 MB'), 1572864)
    assert.equal(parseBytes('en', '2GB'), 2 * 1024 ** 3)
    assert.equal(parseBytes('fr-CA', `2${NBSP}Go`), 2 * 1024 ** 3)
    assert.equal(parseBytes('en', '3 gio'), 3 * 1024 ** 3)
    assert.equal(parseBytes('en', '4 KiB'), 4096)
    assert.equal(parseBytes('en', '5k'), 5120)
    assert.equal(parseBytes('en', '1 TB'), 1024 ** 4)
    assert.equal(parseBytes('en', '500'), 500)
    assert.equal(parseBytes('fr-CA', '500 o'), 500)
    assert.equal(parseBytes('en', '500 b'), 500)
  })

  it('is null when blank and NaN when unreadable', () => {
    assert.equal(parseBytes('en', '  '), null)
    for (const bad of ['MB', '5 xb', '5 mbb', '1.2.3 MB']) assert.ok(Number.isNaN(parseBytes('en', bad) as number), bad)
  })
})

describe('Intl helpers', () => {
  it('format dates and times in the catalog locale and a given zone', () => {
    const zone = { timeZone: 'UTC' }
    assert.match(formatDate('fr-CA', WHEN, zone), /^24 déc\. 2026$/)
    assert.match(formatDate('en', new Date(WHEN), zone), /^Dec 24, 2026$/)
    assert.match(formatTime('fr-CA', Date.parse(WHEN), zone), /^15 h 05$/)
    assert.match(formatTime('en', WHEN, zone), /^3:05\sPM$/)
    assert.match(formatDateTime('fr-CA', WHEN, zone), /^24 déc\. 2026,? (?:à )?15 h 05$/)
    assert.match(formatDateTime('en-XA', WHEN, zone), /^Dec 24, 2026,? (?:at )?3:05\sPM$/)
    assert.match(formatTime('en', WHEN, { timeZone: 'UTC', hour12: false }), /^15:05$/)
  })

  it('format numbers, percents, lists and relative times', () => {
    assert.equal(formatNumber('fr-CA', 1234567.5), `1${NBSP}234${NBSP}567,5`)
    assert.equal(formatNumber('en', 1234567.5), '1,234,567.5')
    assert.equal(formatPercent('fr-CA', 0.256), `26${NBSP}%`)
    assert.equal(formatPercent('en', 0.256, 1), '25.6%')
    assert.equal(formatList('fr-CA', ['a', 'b', 'c']), 'a, b et c')
    assert.equal(formatList('en', ['a', 'b', 'c']), 'a, b, and c')
    assert.equal(formatList('en', ['a', 'b'], 'disjunction'), 'a or b')
    assert.equal(formatRelative('fr-CA', -3, 'day'), 'il y a 3 jours')
    assert.equal(formatRelative('en', -1, 'day'), 'yesterday')
    assert.equal(formatRelative('en', -1, 'day', 'always'), '1 day ago')
  })

  it('format a duration from its largest unit down, without zero units', () => {
    assert.equal(formatDuration('fr-CA', 3725).replaceAll(/\s/g, ' '), '1 h 2 min 5 s')
    assert.equal(formatDuration('en', 90_061), '1 day 1 hr 1 min 1 sec')
    assert.equal(formatDuration('en', 7200.4), '2 hr')
    assert.equal(formatDuration('en', 0), '0 sec')
    assert.equal(formatDuration('en', -5), '0 sec')
  })

  it('sort with the locale rules', () => {
    const words = ['z', 'é', 'e', 'a', 'E']
    assert.deepEqual([...words].sort(collator('fr-CA').compare), ['a', 'e', 'E', 'é', 'z'])
    assert.deepEqual(['a10', 'a9'].sort(collator('en', { numeric: true }).compare), ['a9', 'a10'])
  })
})
