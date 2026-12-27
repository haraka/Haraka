import assert from 'node:assert/strict'
import { test } from 'node:test'
import { followStart, newForm } from '../../src/webmail/cal/event-form.ts'
import { localMs } from '../../src/webmail/cal/time.ts'

const opened = newForm(localMs('2026-12-27T10:00'), { calendarId: 'c1', zone: 'Europe/London' })

test('the custom repeat weekday follows Starts while it is the weekday of the old Starts', () => {
  const moved = followStart(opened, { ...opened, startDate: '2029-06-04', endDate: '2029-06-04' })
  assert.deepEqual(moved.repeat.byDay, ['mo'])
  const again = followStart(moved, { ...moved, startDate: '2029-06-06' })
  assert.deepEqual(again.repeat.byDay, ['we'])
})

test('days the user picked stay when Starts changes', () => {
  const picked = { ...opened, repeat: { ...opened.repeat, byDay: ['su', 'we'] as typeof opened.repeat.byDay } }
  assert.deepEqual(followStart(picked, { ...picked, startDate: '2029-06-04' }).repeat.byDay, ['su', 'we'])
})

test('a cleared Starts leaves the repeat alone', () => {
  assert.deepEqual(followStart(opened, { ...opened, startDate: '' }).repeat.byDay, ['su'])
})
