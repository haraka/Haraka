import assert from 'node:assert/strict'
import { test } from 'node:test'
import { holdUntil, mondayMorning, scheduleProblem, tomorrowMorning } from '../../src/webmail/schedule.ts'

test('presets are local 08:00', () => {
  const wed = new Date(2026, 11, 2, 15, 30) // Wednesday
  assert.equal(new Date(tomorrowMorning(wed)).toString(), new Date(2026, 11, 3, 8, 0).toString())
  assert.equal(new Date(mondayMorning(wed)).toString(), new Date(2026, 11, 7, 8, 0).toString())
  const mon = new Date(2026, 11, 7, 9, 0)
  assert.equal(new Date(mondayMorning(mon)).toString(), new Date(2026, 11, 14, 8, 0).toString())
  const sun = new Date(2026, 11, 6, 22, 0)
  assert.equal(new Date(mondayMorning(sun)).toString(), new Date(2026, 11, 7, 8, 0).toString())
})

test('holdUntil and scheduleProblem', () => {
  assert.equal(holdUntil(Date.UTC(2026, 11, 3, 7, 0, 0, 500)), '2026-12-03T07:00:00Z')
  const now = Date.UTC(2026, 11, 1)
  assert.equal(scheduleProblem(now + 3_600_000, now, 0), 'This server cannot send later')
  assert.equal(scheduleProblem(now + 1000, now, 3600), 'Pick a time at least a minute from now')
  assert.equal(scheduleProblem(Number.NaN, now, 3600), 'Pick a time at least a minute from now')
  assert.equal(scheduleProblem(now + 40 * 86_400_000, now, 30 * 86_400), 'The server holds mail for at most 30 days')
  assert.equal(scheduleProblem(now + 3_600_000, now, 30 * 86_400), null)
})
