import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDays, dayIn, parseBookPath, slotsByDay, visitorZone, weekDays, weekRange } from '../../src/webmail/book.ts'

test('the booking page address names the page, and the visitor link its booking', () => {
  assert.deepEqual(parseBookPath('/book/alice-intro'), { slug: 'alice-intro', token: null })
  assert.deepEqual(parseBookPath('/book/alice-intro/'), { slug: 'alice-intro', token: null })
  assert.deepEqual(parseBookPath('/book/alice-intro/b/tok'), { slug: 'alice-intro', token: 'tok' })
  for (const p of ['/', '/book', '/book/a/b', '/book/a/x/tok', '/webmail/a']) assert.equal(parseBookPath(p), null, p)
})

test('slots fall on their day in the visitor zone', () => {
  const slots = [
    { start: '2026-03-03T08:00:00.000Z', end: '2026-03-03T08:30:00.000Z' },
    { start: '2026-03-02T23:30:00.000Z', end: '2026-03-03T00:00:00.000Z' },
    { start: '2026-03-02T08:00:00.000Z', end: '2026-03-02T08:30:00.000Z' },
  ]
  assert.deepEqual(
    slotsByDay(slots, 'UTC').map(([d, l]) => [d, l.length]),
    [
      ['2026-03-02', 2],
      ['2026-03-03', 1],
    ],
  )
  // 23:30 UTC is already Tuesday in Berlin
  assert.deepEqual(
    slotsByDay(slots, 'Europe/Berlin').map(([d, l]) => [d, l.length]),
    [
      ['2026-03-02', 1],
      ['2026-03-03', 2],
    ],
  )
  assert.equal(dayIn('2026-03-02T23:30:00.000Z', 'America/New_York'), '2026-03-02')
  assert.equal(typeof visitorZone(), 'string')
})

test('a week is seven days in the visitor zone, each with its slots, asked for with a margin', () => {
  const slots = [
    { start: '2026-03-01T23:30:00.000Z', end: '2026-03-02T00:00:00.000Z' },
    { start: '2026-03-03T08:00:00.000Z', end: '2026-03-03T08:30:00.000Z' },
    { start: '2026-03-09T08:00:00.000Z', end: '2026-03-09T08:30:00.000Z' },
  ]
  const week = weekDays('2026-03-02', slots, 'Europe/Berlin')
  assert.deepEqual(
    week.map((d) => [d.day, d.slots.length]),
    [
      ['2026-03-02', 1],
      ['2026-03-03', 1],
      ['2026-03-04', 0],
      ['2026-03-05', 0],
      ['2026-03-06', 0],
      ['2026-03-07', 0],
      ['2026-03-08', 0],
    ],
  )
  assert.equal(addDays('2026-02-28', 1), '2026-03-01')
  assert.equal(addDays('2026-03-02', -7), '2026-02-23')
  const r = weekRange('2026-03-02')
  assert.deepEqual([r.from.toISOString(), r.to.toISOString()], ['2026-03-01T00:00:00.000Z', '2026-03-10T00:00:00.000Z'])
})
