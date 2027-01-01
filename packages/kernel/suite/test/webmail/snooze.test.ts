import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPatch, inversePatch } from '../../src/webmail/state/mail.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { presets, snoozeProblem, untilText } from '../../src/webmail/snooze.ts'
import { newMailNotices } from '../../src/webmail/push.ts'
import { swText } from '../../src/webmail/sw.i18n.ts'

const local = (...a: [number, number, number, number, number]) => new Date(...a)
const at = (p: { at: number }) => new Date(p.at).toString()

test('presets: three hours, 18:00, tomorrow, Saturday and Monday at 08:00, local', () => {
  const wed = local(2026, 11, 2, 15, 30)
  const list = presets(wed)
  assert.deepEqual(
    list.map((p) => p.id),
    ['evening', 'later', 'tomorrow', 'weekend', 'nextWeek'],
  )
  assert.deepEqual(list.map(at), [
    local(2026, 11, 2, 18, 0).toString(),
    local(2026, 11, 2, 18, 30).toString(),
    local(2026, 11, 3, 8, 0).toString(),
    local(2026, 11, 5, 8, 0).toString(),
    local(2026, 11, 7, 8, 0).toString(),
  ])
})

test('presets: a time that passed or repeats another is left out', () => {
  const fridayNight = local(2026, 11, 4, 20, 0)
  const ids = presets(fridayNight).map((p) => p.id)
  assert.ok(!ids.includes('evening'), '18:00 has passed')
  assert.ok(!ids.includes('weekend'), 'tomorrow is the Saturday')
  const sunday = presets(local(2026, 11, 6, 9, 0))
  assert.ok(!sunday.some((p) => p.id === 'nextWeek'), 'tomorrow is the Monday')
  const saturday = presets(local(2026, 11, 5, 9, 0))
  assert.equal(
    at(saturday.find((p) => p.id === 'weekend') as { at: number }),
    local(2026, 11, 12, 8, 0).toString(),
    'a Saturday offers the next one',
  )
})

test('untilText: the time today, the weekday within the week, else the date', () => {
  const now = local(2026, 11, 2, 15, 30)
  assert.match(untilText(local(2026, 11, 2, 18, 0).getTime(), now), /^6:00/)
  assert.match(untilText(local(2026, 11, 4, 8, 0).getTime(), now), /^Fri/)
  assert.match(untilText(local(2026, 11, 20, 8, 0).getTime(), now), /^Dec 20, 8:00/)
  assert.match(untilText(local(2027, 0, 5, 8, 0).getTime(), now), /2027/)
})

test('snoozeProblem: a minute ahead at least, the server limit at most', () => {
  const now = Date.UTC(2026, 11, 1)
  const year = 365 * 86_400
  assert.equal(snoozeProblem(now + 3_600_000, now, year), null)
  assert.equal(snoozeProblem(now + 30_000, now, year), 'Pick a time at least a minute from now')
  assert.equal(snoozeProblem(Number.NaN, now, year), 'Pick a time at least a minute from now')
  assert.equal(snoozeProblem(now + year * 1000, now, year), null)
  assert.equal(snoozeProblem(now + year * 1000 + 1, now, year), 'Mail can be snoozed for at most 365 days')
})

const email = (extra: Partial<Email> = {}) => ({ id: 'e1', mailboxIds: { a: true }, keywords: {}, ...extra }) as Email

test('a snoozed patch sets the wake time, and its inverse puts back what was there', () => {
  const asked = { snoozed: { until: '2026-12-03T13:00:00Z', moveToMailboxId: 'a' } }
  const e = email()
  const now = applyPatch(e, asked)
  assert.deepEqual(now.snoozed, { until: '2026-12-03T13:00:00Z', moveToMailboxId: 'a' })
  assert.deepEqual(inversePatch(e, asked), { snoozed: null })
  const snoozed = email({ snoozed: { until: '2026-12-02T13:00:00Z', moveToMailboxId: 'b' } })
  assert.deepEqual(inversePatch(snoozed, asked), { snoozed: { until: '2026-12-02T13:00:00Z', moveToMailboxId: 'b' } })
  assert.equal(applyPatch(snoozed, { snoozed: null }).snoozed, null)
  assert.equal('snoozed' in applyPatch(e, { 'keywords/$seen': true }), false)
})

test('mail that wakes notifies like new mail only because the server dates it at the wake', () => {
  const mail = (receivedAt: string) => ({
    mailboxes: [{ id: 'in', role: 'inbox', unreadEmails: 1 }],
    emails: [
      {
        id: 'woken',
        from: [{ name: 'Carol', email: 'carol@example.org' }],
        subject: 'Invoice',
        preview: 'Please pay',
        receivedAt,
        keywords: {},
        mailboxIds: { in: true },
      },
      {
        id: 'seen-before',
        from: [{ name: 'Bob', email: 'bob@example.org' }],
        subject: 'Hello',
        preview: 'Hi',
        receivedAt: '2026-12-02T09:00:00Z',
        keywords: {},
        mailboxIds: { in: true },
      },
    ],
  })
  const mark = { id: 'seen-before', receivedAt: '2026-12-02T09:00:00Z' }
  const text = swText.in('en')
  assert.equal(newMailNotices(mail('2026-12-03T08:00:00Z'), mark, 'https://x/webmail/', text).notices.length, 1)
  // an old date, as a plain move would leave it, sorts below the mark and stays silent
  assert.equal(newMailNotices(mail('2026-11-20T08:00:00Z'), mark, 'https://x/webmail/', text).notices.length, 0)
})
