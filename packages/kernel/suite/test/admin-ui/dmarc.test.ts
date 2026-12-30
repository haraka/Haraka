import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  chartDays,
  type DmarcSource,
  knownShare,
  lastDays,
  listSources,
  periodText,
  ruaAddresses,
} from '../../src/admin-ui/dmarc.ts'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 30, 15)

const source = (ip: string, messages: number, failing: number, lastSeen = 0): DmarcSource => ({
  ip,
  messages,
  failing,
  lastSeen,
  aligned: messages - failing,
  dkimAligned: 0,
  spfAligned: 0,
  headerFrom: [],
  reporters: [],
  firstSeen: 0,
})

describe('the DMARC page logic', () => {
  test('lastDays ends on the date of now, oldest first', () => {
    assert.deepEqual(lastDays(3, NOW), ['2026-12-28', '2026-12-29', '2026-12-30'])
    assert.equal(lastDays(90, NOW).length, 90)
  })

  test('chartDays fills the days without reports with zeros and counts the unknown rest', () => {
    const days = chartDays(
      [
        { day: '2026-12-30', messages: 10, aligned: 6, failing: 1 },
        { day: '2026-11-01', messages: 99, aligned: 99, failing: 0 },
      ],
      3,
      NOW,
    )
    assert.deepEqual(days, [
      { day: '2026-12-28', aligned: 0, failing: 0, unknown: 0 },
      { day: '2026-12-29', aligned: 0, failing: 0, unknown: 0 },
      { day: '2026-12-30', aligned: 6, failing: 1, unknown: 3 },
    ])
  })

  test('knownShare is a percent of the messages with a result, null without any', () => {
    assert.equal(knownShare(1, { aligned: 3, failing: 0 }), 33.3)
    assert.equal(knownShare(0, { aligned: 0, failing: 0 }), null)
  })

  test('listSources sorts by the column, most first, and keeps only the failing ones when asked', () => {
    const items = [source('10.0.0.2', 5, 0, 30), source('10.0.0.1', 5, 2, 10), source('10.0.0.3', 9, 1, 20)]
    assert.deepEqual(
      listSources(items, 'messages', false).map((s) => s.ip),
      ['10.0.0.3', '10.0.0.1', '10.0.0.2'],
    )
    assert.deepEqual(
      listSources(items, 'failing', false).map((s) => s.ip),
      ['10.0.0.1', '10.0.0.3', '10.0.0.2'],
    )
    assert.deepEqual(
      listSources(items, 'lastSeen', false).map((s) => s.ip),
      ['10.0.0.2', '10.0.0.3', '10.0.0.1'],
    )
    assert.deepEqual(
      listSources(items, 'messages', true).map((s) => s.ip),
      ['10.0.0.3', '10.0.0.1'],
    )
  })

  test('periodText is one date for a report of one day, a range for more', () => {
    const begin = Date.UTC(2026, 11, 29)
    assert.equal(periodText(begin, begin + DAY - 1000), '2026-12-29')
    assert.equal(periodText(begin, begin + DAY), '2026-12-29')
    assert.equal(periodText(begin, begin + 2 * DAY), '2026-12-29 → 2026-12-30')
  })

  test('ruaAddresses reads every mailto address of a record, without size limits', () => {
    assert.deepEqual(ruaAddresses('v=DMARC1; p=none; rua=mailto:a@x.test!10m, mailto:b%40y.test ;ruf=mailto:f@x.test'), [
      'a@x.test',
      'b@y.test',
    ])
    assert.deepEqual(ruaAddresses('v=DMARC1; p=none'), [])
    assert.deepEqual(ruaAddresses('v=DMARC1; p=none; rua=https://x.test/r'), [])
  })
})
