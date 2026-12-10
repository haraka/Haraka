import { createHash } from 'node:crypto'
import type { Brand } from '@haraka/core'

/** An address book or calendar. Stable across display-name changes; the JMAP AddressBook/Calendar id. */
export type CollectionId = Brand<string, 'CollectionId'>

/**
 * One stored resource (one vCard, or one iCalendar object with one UID). Stable across MOVE between collections of the
 * account; the JMAP ContactCard id and the id of the CalendarEvent of its main component.
 */
export type ObjectId = Brand<string, 'ObjectId'>

/** Strong entity tag (RFC 9110 §8.8.3) without the quotes. Equal bytes give equal tags. */
export type Etag = Brand<string, 'Etag'>

/** RFC 6638 §3.2.10 Schedule-Tag without the quotes; changes only on scheduling-significant changes. */
export type ScheduleTag = Brand<string, 'ScheduleTag'>

/**
 * A position in the account's groupware change log: one counter per account over every collection of both kinds,
 * separate from the mail MODSEQ. The RFC 6578 sync token of any collection and the JMAP state of every calendar and
 * contacts type. 63-bit, so never a JS number.
 */
export type SyncToken = bigint

/** The ETag of stored bytes: base64url sha-256, truncated to 128 bits. Every driver uses this, so tags survive a migration. */
export function etagOf(bytes: Uint8Array): Etag {
  return createHash('sha256').update(bytes).digest('base64url').slice(0, 22) as Etag
}
