import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  answerText,
  blocklistAlerts,
  blocklistsByAddress,
  usesSpamhausWithoutKey,
} from '../../src/admin-ui/blocklists.ts'
import type { BlocklistRow, BlocklistStatus } from '../../src/admin-ui/onboard.ts'

const row = (address: string, list: string, r: Partial<BlocklistRow> = {}): BlocklistRow => ({
  address,
  list,
  status: 'clean',
  answers: [],
  meanings: [],
  unchecked: null,
  checkedAt: '2026-12-16T00:00:00.000Z',
  listedSince: null,
  mutedUntil: null,
  delist: null,
  ...r,
})

const status = (results: BlocklistRow[], o: Partial<BlocklistStatus> = {}): BlocklistStatus => ({
  enabled: true,
  dqs: false,
  addresses: ['8.8.8.8', '9.9.9.9', '2a00:1450::1'],
  skipped: [],
  more: 0,
  lists: [{ zone: 'zen.spamhaus.org', ipv4: true, ipv6: true, delist: null }],
  results,
  checkedAt: null,
  ...o,
})

const listed = row('8.8.8.8', 'zen.spamhaus.org', {
  status: 'listed',
  answers: ['127.0.0.2', '127.0.0.4'],
  meanings: ['SBL: a spam source', null],
})
const muted = row('8.8.8.8', 'bl.spamcop.net', { status: 'listed', mutedUntil: '2026-12-20T00:00:00.000Z' })
const unknown = row('8.8.8.8', 'bip.virusfree.cz', { status: 'unknown', unchecked: 'no answer in time' })

test('the banner shows listed pairs that are not muted', () => {
  assert.deepEqual(blocklistAlerts(status([unknown, muted, listed, row('9.9.9.9', 'zen.spamhaus.org')])), [listed])
})

test('per address: listings first, then muted ones, then what could not be checked; clean lists counted', () => {
  const groups = blocklistsByAddress(
    status([unknown, muted, listed, row('8.8.8.8', 'bl.blocklist.de'), row('9.9.9.9', 'zen.spamhaus.org')]),
  )
  assert.deepEqual(
    groups.map((g) => [g.address, g.rows.map((r) => r.list), g.clean, g.unchecked]),
    [
      ['8.8.8.8', ['zen.spamhaus.org', 'bl.spamcop.net', 'bip.virusfree.cz'], 1, false],
      ['9.9.9.9', [], 1, false],
      ['2a00:1450::1', [], 0, true],
    ],
  )
})

test('answers with their meanings, and the Spamhaus note only without a DQS key', () => {
  assert.equal(answerText(listed), '127.0.0.2 (SBL: a spam source), 127.0.0.4')
  assert.equal(usesSpamhausWithoutKey(status([])), true)
  assert.equal(usesSpamhausWithoutKey(status([], { dqs: true })), false)
  assert.equal(usesSpamhausWithoutKey(status([], { lists: [] })), false)
})
