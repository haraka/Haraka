import { HarakaError, type HarakaErrorOptions } from 'haraka/core'
import type { CollectionId, ObjectId } from './ids.ts'

/**
 * Groupware error codes. Each maps to one HTTP status and DAV precondition, and to one JMAP SetError, so protocol
 * layers never parse messages. `temporary` errors become 503 / JMAP `serverUnavailable`.
 */
export type GroupwareErrorCode =
  /** 404; JMAP `notFound`. */
  | 'GW_NO_COLLECTION'
  /** 404; JMAP `notFound`. */
  | 'GW_NO_OBJECT'
  /** MKCOL/MKCALENDAR on a taken name: 405 (RFC 4918 §9.3.1); JMAP `alreadyExists`. */
  | 'GW_EXISTS'
  /** If-Match, If-None-Match or If-Schedule-Tag-Match failed: 412. */
  | 'GW_PRECONDITION'
  /** CALDAV:/CARDDAV:no-uid-conflict (403); JMAP `alreadyExists` with `existingId`. Thrown as `UidConflictError`. */
  | 'GW_UID_CONFLICT'
  /** CALDAV:valid-calendar-data, valid-calendar-object-resource, CARDDAV:valid-address-data; JMAP `invalidProperties`. */
  | 'GW_INVALID_DATA'
  /** CALDAV:supported-calendar-component, CARDDAV:supported-address-data; JMAP `invalidProperties`. */
  | 'GW_UNSUPPORTED'
  /** CALDAV:/CARDDAV:max-resource-size (403); JMAP `tooLarge`. */
  | 'GW_TOO_BIG'
  /** 507 with DAV:quota-not-exceeded (RFC 4331); JMAP `overQuota`. */
  | 'GW_OVER_QUOTA'
  /** Collection or object count limit: 403 / 507; JMAP `limit`. */
  | 'GW_LIMIT'
  /** The operation is never allowed here (deleting the scheduling inbox, MOVE of a collection): 403; JMAP `forbidden`. */
  | 'GW_FORBIDDEN'
  /** The actor lacks the right on a collection it knows (sharing, RFC 3744 §7.1.1): 403; JMAP `forbidden`. */
  | 'GW_NO_PERMISSION'
  /** Store process down, database unreachable, lock timeout: 503. */
  | 'GW_UNAVAILABLE'
  /** A held write lost its compare-and-swap to other writes too often: 503 with a short Retry-After. */
  | 'GW_BUSY'
  /** Checksum or invariant failure found on read. */
  | 'GW_CORRUPT'

/** Why data was refused; DAV picks the precondition element from it, JMAP the SetError description. */
export type InvalidDataReason =
  /** Not iCalendar/vCard per the grammar (line folding, escaping, BEGIN/END nesting). */
  | 'syntax'
  /** RFC 4791 §4.1: one UID per resource; overrides must share the main component's UID. */
  | 'uid'
  /** RFC 4791 §4.1: a stored calendar object resource carries no METHOD. */
  | 'method'
  /** RFC 4791 §4.1: one component type per resource (VTIMEZONE aside). */
  | 'mixed-components'
  | 'date'
  | 'recurrence'
  /** VTIMEZONE missing for a TZID that is not an IANA name (RFC 7809 lets clients omit IANA ones). */
  | 'timezone'
  /** The vCard version is neither 3.0 nor 4.0. */
  | 'version'
  /** A required property is missing (VERSION, FN for vCard 4, DTSTART for VEVENT without METHOD). */
  | 'required'

export class GroupwareError extends HarakaError<GroupwareErrorCode> {
  /** Set for `GW_INVALID_DATA`. */
  readonly reason: InvalidDataReason | null

  constructor(
    code: GroupwareErrorCode,
    message: string,
    options: HarakaErrorOptions & { readonly reason?: InvalidDataReason } = {},
  ) {
    super(code, message, options)
    this.reason = options.reason ?? null
  }
}

/** The resource that already holds the UID: DAV puts its href in the no-uid-conflict body, JMAP its id in `existingId`. */
export class UidConflictError extends GroupwareError {
  readonly existing: { readonly collection: CollectionId; readonly name: string; readonly id: ObjectId }

  constructor(uid: string, existing: UidConflictError['existing']) {
    super('GW_UID_CONFLICT', `UID ${uid} is already used by ${existing.name}`)
    this.existing = existing
  }
}
