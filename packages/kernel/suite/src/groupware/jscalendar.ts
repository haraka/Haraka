import type { JCalComponent, JCalProperty } from './content-line.ts'

/**
 * JSCalendar 2.0 (draft-ietf-calext-jscalendarbis-24, which obsoletes RFC 8984), as JMAP Calendars
 * (draft-ietf-jmap-calendars-35) stores it. Version 2.0 has Event and Group only; Task is reserved, so VTODO and
 * VJOURNAL have no JSCalendar form here.
 *
 * Every object may carry vendor-specific properties (§1.8.1): names with a colon, such as `example.com:foo`.
 */
type Vendor = { readonly [vendor: `${string}:${string}`]: unknown }

/** `YYYY-MM-DDThh:mm:ssZ`, upper case, fractional seconds only when non-zero (§1.5.4). */
export type UTCDateTime = string
/** `YYYY-MM-DDThh:mm:ss` without offset (§1.5.5): wall-clock time in the object's `timeZone`. */
export type LocalDateTime = string
/** ISO 8601 subset `P…`, non-negative (§1.5.6). */
export type Duration = string
/** `Duration` with an optional leading `-` (§1.5.7). */
export type SignedDuration = string
/** An IANA time zone name (§1.5.8). */
export type TimeZoneId = string
/** Object ids: 1–255 octets of `A–Za-z0-9-_` (§1.5.1). */
export type JSId = string

/**
 * JSON-pointer paths (implicit leading `/`) to values; null removes (§1.5.9). In 2.0 a pointer may replace an existing
 * array member, never insert one.
 */
export type PatchObject = { readonly [pointer: string]: unknown }

/** A `recurrenceOverrides` value that removes the instance, like EXDATE (§3.3.4). */
export interface ExclusionPatch {
  readonly excluded: true
}

/** A set: every value is `true`. */
export type JSSet = { readonly [key: string]: true }

export type RelationType = 'first' | 'next' | 'child' | 'parent' | 'snooze' | (string & {})

export interface Relation extends Vendor {
  readonly '@type'?: 'Relation'
  /** Empty = `parent`. */
  readonly relation?: { readonly [K in RelationType]?: true }
}

export interface Link extends Vendor {
  readonly '@type'?: 'Link'
  readonly href: string
  readonly contentType?: string
  readonly size?: number
  /** Default `enclosure`: an attachment. */
  readonly rel?: string
  readonly display?: { readonly [K in 'badge' | 'graphic' | 'fullsize' | 'thumbnail' | (string & {})]?: true }
  readonly title?: string
  /** JMAP Calendars §5.3: an attachment may name an account blob instead of `href`. */
  readonly blobId?: string
}

export interface Location extends Vendor {
  readonly '@type'?: 'Location'
  readonly name?: string
  /** RFC 4589 location types. */
  readonly locationTypes?: JSSet
  /** A `geo:` URI (RFC 5870). */
  readonly coordinates?: string
  readonly links?: { readonly [id: JSId]: Link }
  readonly iCalendar?: ICalComponent
}

export type VirtualLocationFeature = 'audio' | 'chat' | 'feed' | 'moderator' | 'phone' | 'screen' | 'video'

export interface VirtualLocation extends Vendor {
  readonly '@type'?: 'VirtualLocation'
  readonly name?: string
  readonly uri: string
  readonly features?: { readonly [K in VirtualLocationFeature | (string & {})]?: true }
}

export type Weekday = 'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su'

export interface NDay {
  readonly '@type'?: 'NDay'
  readonly day: Weekday
  /** Non-zero; negative counts from the end of the period. */
  readonly nthOfPeriod?: number
}

/** The RFC 5545 RECUR value with RFC 7529 RSCALE/SKIP (§3.3.3). */
export interface RecurrenceRule extends Vendor {
  readonly '@type'?: 'RecurrenceRule'
  readonly frequency: 'yearly' | 'monthly' | 'weekly' | 'daily' | 'hourly' | 'minutely' | 'secondly'
  readonly interval?: number
  readonly rscale?: string
  readonly skip?: 'omit' | 'backward' | 'forward'
  readonly firstDayOfWeek?: Weekday
  readonly byDay?: readonly NDay[]
  readonly byMonthDay?: readonly number[]
  /** `"1"`–`"12"`, with an `L` suffix for RSCALE leap months. */
  readonly byMonth?: readonly string[]
  readonly byYearDay?: readonly number[]
  readonly byWeekNo?: readonly number[]
  readonly byHour?: readonly number[]
  readonly byMinute?: readonly number[]
  readonly bySecond?: readonly number[]
  readonly bySetPosition?: readonly number[]
  /** Not with `until`. */
  readonly count?: number
  /** In the object's `timeZone`; not with `count`. */
  readonly until?: LocalDateTime
}

export type ParticipationStatus = 'needs-action' | 'accepted' | 'declined' | 'tentative' | 'delegated'
export type ParticipantKind = 'individual' | 'group' | 'location' | 'resource'
export type ParticipantRole = 'chair' | 'required' | 'optional' | 'informational'

export interface Participant extends Vendor {
  readonly '@type'?: 'Participant'
  readonly name?: string
  readonly email?: string
  readonly description?: string
  readonly descriptionContentType?: string
  /** The CAL-ADDRESS (usually `mailto:`) of ATTENDEE/ORGANIZER; every scheduling property below requires it. */
  readonly calendarAddress?: string
  readonly kind?: ParticipantKind | (string & {})
  readonly role?: ParticipantRole | (string & {})
  readonly isOwner?: boolean
  readonly participationStatus?: ParticipationStatus | (string & {})
  readonly expectReply?: boolean
  /** The From address of the iMIP message that last updated this participant, when it differs from `calendarAddress`. */
  readonly sentBy?: string
  readonly delegatedTo?: JSSet
  readonly delegatedFrom?: JSSet
  readonly memberOf?: JSSet
  readonly links?: { readonly [id: JSId]: Link }
  /** RFC 8984 §4.4.6 (SCHEDULE-STATUS): the status codes of the last scheduling message sent to this participant. */
  readonly scheduleStatus?: readonly string[]
  /** JMAP Calendars §5.2.1: SEQUENCE of the last iTIP reply applied for this participant. */
  readonly scheduleSequence?: number
  /** JMAP Calendars §5.2.2: DTSTAMP of that reply. */
  readonly scheduleUpdated?: UTCDateTime
  readonly iCalendar?: ICalComponent
}

export interface OffsetTrigger {
  readonly '@type'?: 'OffsetTrigger'
  readonly offset: SignedDuration
  readonly relativeTo?: 'start' | 'end'
}

export interface AbsoluteTrigger {
  readonly '@type': 'AbsoluteTrigger'
  readonly when: UTCDateTime
}

/** A trigger type this implementation does not know; kept as received (§3.5.1). */
export interface UnknownTrigger {
  readonly '@type': string
  readonly [property: string]: unknown
}

export interface Alert extends Vendor {
  readonly '@type'?: 'Alert'
  readonly trigger: OffsetTrigger | AbsoluteTrigger | UnknownTrigger
  readonly acknowledged?: UTCDateTime
  /** Keys are other alert ids; `snooze` marks the alert this one snoozes. */
  readonly relatedTo?: { readonly [alertId: JSId]: Relation }
  readonly action?: 'display' | 'email' | (string & {})
  readonly iCalendar?: ICalComponent
}

/** Common properties of calendar objects (§3) as an Event carries them, plus the Event ones (§4.1). */
export interface JSCalendarEvent extends Vendor {
  readonly '@type': 'Event'
  readonly uid: string
  /** Set when the Event stands alone; omitted inside a Group's `entries`. */
  readonly version?: '2.0'
  readonly relatedTo?: { readonly [uid: string]: Relation }
  readonly prodId?: string
  readonly created?: UTCDateTime
  readonly updated?: UTCDateTime
  readonly sequence?: number
  /** iTIP method in lower case; only on scheduling messages, never on stored events. */
  readonly method?: Lowercase<ItipMethodName>
  readonly title?: string
  readonly description?: string
  readonly descriptionContentType?: string
  readonly showWithoutTime?: boolean
  readonly locations?: { readonly [id: JSId]: Location }
  readonly mainLocationId?: JSId
  readonly virtualLocations?: { readonly [id: JSId]: VirtualLocation }
  readonly links?: { readonly [id: JSId]: Link }
  readonly locale?: string
  readonly keywords?: JSSet
  readonly categories?: JSSet
  readonly color?: string
  /** Set on a stand-alone instance; then `recurrenceRule` and `recurrenceOverrides` are absent. */
  readonly recurrenceId?: LocalDateTime
  readonly recurrenceIdTimeZone?: TimeZoneId
  readonly recurrenceRule?: RecurrenceRule
  /** Keys are recurrence ids; `{ excluded: true }` removes the instance, any other patch adds or changes one. */
  readonly recurrenceOverrides?: { readonly [recurrenceId: LocalDateTime]: PatchObject | ExclusionPatch }
  readonly priority?: number
  readonly freeBusyStatus?: 'free' | 'busy' | (string & {})
  /** Unknown values must be kept and treated as `private`. */
  readonly privacy?: 'public' | 'private' | 'secret' | (string & {})
  readonly organizerCalendarAddress?: string
  readonly sentBy?: string
  readonly participants?: { readonly [id: JSId]: Participant }
  readonly alerts?: { readonly [id: JSId]: Alert }
  readonly start: LocalDateTime
  /** Absent: floating time. */
  readonly timeZone?: TimeZoneId
  readonly duration?: Duration
  readonly endTimeZone?: TimeZoneId
  readonly status?: 'confirmed' | 'cancelled' | 'tentative' | (string & {})
  /** JMAP Calendars §5.1: anyone may add themselves as a participant. */
  readonly mayInviteSelf?: boolean
  /** JMAP Calendars §5.1: any participant may add others. */
  readonly mayInviteOthers?: boolean
  /** JMAP Calendars §5.1: only owners and oneself are shown to non-editors. */
  readonly hideAttendees?: boolean
  readonly iCalendar?: ICalComponent
}

export interface JSCalendarGroup extends Vendor {
  readonly '@type': 'Group'
  readonly version: '2.0'
  readonly uid?: string
  readonly prodId?: string
  readonly created?: UTCDateTime
  readonly updated?: UTCDateTime
  readonly title?: string
  readonly description?: string
  readonly descriptionContentType?: string
  readonly locale?: string
  readonly keywords?: JSSet
  readonly categories?: JSSet
  readonly color?: string
  readonly links?: { readonly [id: JSId]: Link }
  readonly entries: readonly JSCalendarEvent[]
  readonly source?: string
  readonly iCalendar?: ICalComponent
}

export type ItipMethodName =
  | 'PUBLISH'
  | 'REQUEST'
  | 'REPLY'
  | 'ADD'
  | 'CANCEL'
  | 'REFRESH'
  | 'COUNTER'
  | 'DECLINECOUNTER'

/**
 * The `iCalendar` conversion property (draft-ietf-calext-jscalendar-icalendar-31 §5.1): iCalendar elements without a
 * standard JSCalendar form, in jCal, so JSCalendar → iCalendar is lossless.
 */
export interface ICalComponent {
  readonly '@type'?: 'ICalComponent'
  /** Lower case, e.g. `vevent`. */
  readonly name: string
  readonly components?: readonly JCalComponent[]
  /** Keyed by the PatchObject path of the JSCalendar element the property converted to. */
  readonly convertedProperties?: { readonly [path: string]: ICalProperty }
  readonly properties?: readonly JCalProperty[]
}

export interface ICalProperty {
  readonly '@type'?: 'ICalProperty'
  readonly name: string
  readonly valueType?: string
  readonly parameters?: { readonly [name: string]: string | readonly string[] }
}

export const isExclusion = (patch: PatchObject | ExclusionPatch): patch is ExclusionPatch =>
  patch.excluded === true && Object.keys(patch).length === 1
