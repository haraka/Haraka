// Calendars and contacts: the contract compiles against the RFC and draft examples, and refuses bad shapes.
import type { AccountId } from 'haraka/core'
import { type DavPath, davHref, parseDavPath, wellKnownMounts } from '#suite/dav/index'
import {
  type Card,
  type CalendarEvent,
  type CollectionId,
  type Etag,
  type GroupwareStore,
  type ImipHooks,
  type JCalProperty,
  type JSCalendarEvent,
  type ParsedObject,
  UidConflictError,
} from 'haraka-suite/groupware'
import type { GroupwareTables } from 'haraka-suite/store'
import { definePluginFor, type HarakaHooks, type HttpMount } from 'haraka'

// jscalendarbis-24 §5.7: a recurring event with overrides and an exclusion.
export const recurring: JSCalendarEvent = {
  '@type': 'Event',
  version: '2.0',
  uid: 'a8df6573-0474-496d-8496-033ad45d7fea',
  updated: '2020-01-02T18:23:04Z',
  title: 'Calculus I',
  start: '2020-01-08T09:00:00',
  timeZone: 'Europe/London',
  duration: 'PT1H30M',
  locations: { mlab: { '@type': 'Location', name: 'Math lab room 1' } },
  recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', until: '2020-06-24T09:00:00' },
  recurrenceOverrides: {
    '2020-01-07T14:00:00': { title: 'Introduction to Calculus I (optional)' },
    '2020-04-01T09:00:00': { excluded: true },
    '2020-06-25T09:00:00': { title: 'Calculus I Exam', duration: 'PT2H' },
  },
  participants: {
    p1: { calendarAddress: 'mailto:teacher@example.com', isOwner: true, participationStatus: 'accepted' },
  },
  'example.com:room-booking': { id: 7 },
}

export const missingStart: JSCalendarEvent = {
  '@type': 'Event',
  uid: 'x',
  // @ts-expect-error typo: only vendor properties (with a colon) are open
  titel: 'x',
  start: '2020-01-01T00:00:00',
}

// @ts-expect-error an Event needs a start
export const noStart: JSCalendarEvent = { '@type': 'Event', uid: 'x' }

export const badRule: JSCalendarEvent = {
  '@type': 'Event',
  uid: 'x',
  start: '2020-01-01T00:00:00',
  // @ts-expect-error not a FREQ
  recurrenceRule: { frequency: 'fortnightly' },
}

// draft-35 §5: a stored CalendarEvent is the Event plus the JMAP properties.
export const jmapEvent: CalendarEvent = {
  ...recurring,
  id: 'e1',
  calendarIds: { c1: true },
  isOrigin: true,
  isDraft: false,
  useDefaultAlerts: false,
}

// RFC 9553 §2 example, as version 2.0 (RFC 9982), with a vCard extension kept (RFC 9555 §2.15).
export const card: Card = {
  '@type': 'Card',
  version: '2.0',
  uid: '22B2C7DF-9120-4969-8460-05956FE6B065',
  kind: 'individual',
  name: {
    components: [
      { kind: 'given', value: 'John' },
      { kind: 'surname', value: 'Doe' },
    ],
    isOrdered: true,
  },
  emails: { e1: { address: 'jdoe@example.com', contexts: { work: true }, vCardParams: { 'x-foo': 'bar' } } },
  anniversaries: { k1: { kind: 'birth', date: { year: 1953, month: 4, day: 15 } } },
  vCardProps: [['x-foo', { group: 'item1' }, 'unknown', 'World!']],
}

// @ts-expect-error an EmailAddress needs an address
export const badEmail: Card = { '@type': 'Card', version: '2.0', emails: { e: { label: 'x' } } }

export const summary: JCalProperty = ['summary', {}, 'text', 'Calculus I']

// A plugin on the iMIP hooks composes with HarakaHooks like any third-party hook map.
const defineImipPlugin = definePluginFor<HarakaHooks & ImipHooks>()

export const alignedOnly = defineImipPlugin({
  name: 'imip-aligned-only',
  hooks: {
    imip_receive(ctx, inbound) {
      ctx.log.info(`${inbound.message.method} ${inbound.message.uid} for ${ctx.imip.account}`)
      if (!inbound.sender.aligned) return { action: 'discard' }
    },
    imip_send(_ctx, outbound) {
      return { ...outbound, to: outbound.to.filter((a) => !a.endsWith('@blocked.example')) }
    },
    imip_received(ctx, _inbound, result) {
      if (result.outcome === 'ignored') ctx.log.info(result.reason)
    },
  },
})

// @ts-expect-error imip_receive may only accept or discard
export const rejecting = defineImipPlugin({ name: 'r', hooks: { imip_receive: () => ({ action: 'tempfail' }) } })

// A CalDAV PUT: conditional write, UID conflict mapped to its href.
export async function put(
  store: GroupwareStore,
  collection: CollectionId,
  name: string,
  bytes: Uint8Array,
  parsed: ParsedObject,
  ifMatch: Etag | null,
): Promise<string> {
  try {
    const r = await store.put(collection, name, bytes, parsed, {
      precondition: ifMatch ? { type: 'match', etag: ifMatch } : { type: 'none' },
      contentType: 'text/calendar; charset=utf-8',
      origin: { via: 'caldav', session: null, principal: null },
    })
    return `"${r.etag}"`
  } catch (err) {
    if (err instanceof UidConflictError) return err.existing.name
    throw err
  }
}

// RFC 6578 sync-collection over changesSince.
export async function sync(store: GroupwareStore, collection: CollectionId, since: bigint | null): Promise<string[]> {
  const r = await store.changesSince({ collection }, since, 100)
  if (r.status === 'expired') return []
  return r.objects.map((c) => (c.removed ? `-${c.name}` : c.name))
}

export function rowsOf(tables: GroupwareTables, collection: CollectionId): number {
  return tables.atomic(() => tables.objects(collection, null, '', 10).length)
}

const path: DavPath | null = parseDavPath('/dav/calendars/a/c/e.ics')
if (path?.type === 'object') {
  const account: AccountId = path.account
  davHref({ type: 'principal', account })
}
export const mounts: readonly HttpMount[] = wellKnownMounts()
