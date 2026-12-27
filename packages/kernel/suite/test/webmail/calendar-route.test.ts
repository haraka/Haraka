import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRoute } from '../../src/webmail/routes.ts'

const dateOf = (hash: string): string => {
  const r = parseRoute(hash)
  assert.equal(r.kind, 'calendar')
  return r.kind === 'calendar' ? r.date : ''
}

test('a calendar route keeps a real date', () => {
  assert.equal(dateOf('#/calendar/week/2028-02-29'), '2028-02-29')
})

test('a calendar route drops a date that does not exist', () => {
  for (const bad of ['2027-13-45', '2027-02-29', '2027-00-10', '2027-04-31', '2027-5-3', 'not-a-date'])
    assert.equal(dateOf(`#/calendar/week/${bad}`), '', bad)
})
