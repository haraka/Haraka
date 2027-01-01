import type { Obj } from './fake-core.ts'
import type { FakeAccount, FakeEmail, FakeMailbox } from './jmap-fake.ts'

const YEAR_MS = 365 * 86_400_000
export const SNOOZE = 'urn:ietf:params:jmap:mail:snooze'
export const MAX_SNOOZE_SECONDS = YEAR_MS / 1000

/** The Snoozed mailbox, made on the first snooze. */
function snoozedBox(a: FakeAccount): FakeMailbox {
  for (const m of a.mailboxes.values()) if (m.role === 'snoozed') return m
  const id = a.newId('m')
  const box: FakeMailbox = { id, name: 'Snoozed', parentId: null, role: 'snoozed', sortOrder: 7, isSubscribed: true }
  a.mailboxes.set(id, box)
  a.bump('Mailbox', id, 'created')
  return box
}

/** The Email/set update of `snoozed`: the error to report, or null once applied (the fake of `jmap/mail/snooze.ts`). */
export function snoozeUpdate(a: FakeAccount, e: FakeEmail, value: Obj | null): Obj | null {
  const now = a.now()
  const snoozed = [...a.mailboxes.values()].find((m) => m.role === 'snoozed')
  if (value === null || value === undefined) {
    const back = e.snoozed && a.mailboxes.has(e.snoozed.returnTo) ? e.snoozed.returnTo : a.role('inbox').id
    if (snoozed !== undefined && e.mailboxIds[snoozed.id]) e.mailboxIds = { [back]: true }
    delete e.snoozed
    return null
  }
  const until = typeof value.until === 'string' ? Date.parse(value.until) : Number.NaN
  if (Number.isNaN(until) || until <= now || until > now + YEAR_MS)
    return { type: 'invalidProperties', properties: ['snoozed/until'] }
  const from = Object.keys(e.mailboxIds).find((m) => m !== snoozed?.id)
  const returnTo = (value.moveToMailboxId as string | undefined) ?? e.snoozed?.returnTo ?? from ?? a.role('inbox').id
  e.snoozed = { until, returnTo }
  e.mailboxIds = { [snoozedBox(a).id]: true }
  return null
}

/** The Email property: when the message returns, and where to. */
export const snoozedView = (e: FakeEmail): Obj | null =>
  e.snoozed === undefined
    ? null
    : { until: new Date(e.snoozed.until).toISOString().replace('.000Z', 'Z'), moveToMailboxId: e.snoozed.returnTo }

/** Brings back every message due: a new message dated now, unread, in its folder (the Inbox when that is gone). */
export function wakeDue(a: FakeAccount): number {
  const now = a.now()
  let woken = 0
  for (const e of [...a.emails.values()]) {
    if (e.snoozed === undefined || e.snoozed.until > now) continue
    const { id: _id, blobId: _b, threadId, size: _s, snoozed, ...rest } = e
    const target = a.mailboxes.has(snoozed.returnTo) ? snoozed.returnTo : a.role('inbox').id
    a.destroyEmail(e.id)
    const { $seen: _seen, ...keywords } = e.keywords
    a.insert({ ...rest, keywords, threadId, receivedAt: new Date(now).toISOString(), mailboxIds: { [target]: true } })
    woken += 1
  }
  return woken
}
