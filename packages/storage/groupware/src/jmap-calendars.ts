import type {
  Alert,
  Duration,
  JSCalendarEvent,
  LocalDateTime,
  PatchObject,
  TimeZoneId,
  UTCDateTime,
} from './jscalendar.ts'

/**
 * JMAP for Calendars, draft-ietf-jmap-calendars-35 (in the RFC Editor queue): the object types, the extra method
 * arguments beyond RFC 8620's standard `/get` `/changes` `/set` `/copy` `/query` `/queryChanges`, and the errors.
 * Served only while `jmap.ini [calendars] enabled` is on; ids are strings as everywhere in JMAP.
 */
export const JMAP_CALENDARS_CAPABILITIES = {
  calendars: 'urn:ietf:params:jmap:calendars',
  availability: 'urn:ietf:params:jmap:principals:availability',
  parse: 'urn:ietf:params:jmap:calendars:parse',
} as const

/** Every method and the capability a request must list in `using` for it. */
export const JMAP_CALENDARS_METHODS = {
  'Calendar/get': JMAP_CALENDARS_CAPABILITIES.calendars,
  'Calendar/changes': JMAP_CALENDARS_CAPABILITIES.calendars,
  'Calendar/set': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/get': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/changes': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/set': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/copy': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/query': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/queryChanges': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEvent/parse': JMAP_CALENDARS_CAPABILITIES.parse,
  'CalendarEventNotification/get': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEventNotification/changes': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEventNotification/set': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEventNotification/query': JMAP_CALENDARS_CAPABILITIES.calendars,
  'CalendarEventNotification/queryChanges': JMAP_CALENDARS_CAPABILITIES.calendars,
  'ParticipantIdentity/get': JMAP_CALENDARS_CAPABILITIES.calendars,
  'ParticipantIdentity/changes': JMAP_CALENDARS_CAPABILITIES.calendars,
  'ParticipantIdentity/set': JMAP_CALENDARS_CAPABILITIES.calendars,
  'Principal/getAvailability': JMAP_CALENDARS_CAPABILITIES.availability,
} as const

export type JmapCalendarsMethod = keyof typeof JMAP_CALENDARS_METHODS

/** §1.5.1: the account capability. */
export interface CalendarsAccountCapability {
  readonly maxCalendarsPerEvent: number | null
  readonly minDateTime: UTCDateTime
  readonly maxDateTime: UTCDateTime
  readonly maxExpandedQueryDuration: Duration
  readonly maxParticipantsPerEvent: number | null
  readonly mayCreateCalendar: boolean
}

/** §1.5.2. */
export interface AvailabilityAccountCapability {
  readonly maxAvailabilityDuration: Duration
}

/** §2.1: the Principal capability (RFC 9670 Principals). */
export interface CalendarsPrincipalCapability {
  readonly accountId: string | null
  readonly mayGetAvailability: boolean
  readonly mayShareWith: boolean
  readonly calendarAddress: string | null
}

/** §4 CalendarRights. */
export interface CalendarRights {
  readonly mayReadFreeBusy: boolean
  readonly mayReadItems: boolean
  readonly mayWriteAll: boolean
  readonly mayWriteOwn: boolean
  readonly mayUpdatePrivate: boolean
  readonly mayRSVP: boolean
  readonly mayShare: boolean
  readonly mayDelete: boolean
}

/** §4. */
export interface Calendar {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly color: string | null
  readonly sortOrder: number
  readonly isSubscribed: boolean
  readonly isVisible: boolean
  readonly isDefault: boolean
  readonly includeInAvailability: 'all' | 'attending' | 'none'
  readonly defaultAlertsWithTime: { readonly [id: string]: Alert } | null
  readonly defaultAlertsWithoutTime: { readonly [id: string]: Alert } | null
  readonly timeZone: TimeZoneId | null
  /** Principal id → rights; null while sharing (RFC 9670) is not offered. */
  readonly shareWith: { readonly [principalId: string]: CalendarRights } | null
  readonly myRights: CalendarRights
}

/** §4.3 extra `Calendar/set` arguments. */
export interface CalendarSetArgs {
  readonly onDestroyRemoveEvents?: boolean
  readonly onSuccessSetIsDefault?: string | null
}

/** §5: a JSCalendar Event plus the JMAP properties. `utcStart`/`utcEnd` only when asked for. */
export interface CalendarEvent extends JSCalendarEvent {
  readonly id: string
  /** Set on a synthetic instance id from `expandRecurrences`. */
  readonly baseEventId?: string | null
  readonly calendarIds: { readonly [calendarId: string]: true }
  readonly isOrigin: boolean
  readonly isDraft: boolean
  readonly useDefaultAlerts: boolean
  readonly utcStart?: UTCDateTime
  readonly utcEnd?: UTCDateTime
}

/** §5.7 extra `CalendarEvent/get` arguments. */
export interface CalendarEventGetArgs {
  readonly recurrenceOverridesBefore?: UTCDateTime | null
  readonly recurrenceOverridesAfter?: UTCDateTime | null
  readonly reduceParticipants?: boolean
  readonly timeZone?: TimeZoneId
}

/** §5.9 extra `CalendarEvent/set` argument. */
export interface CalendarEventSetArgs {
  readonly sendSchedulingMessages?: boolean
}

/** §5.11.1. `after`/`before` are read in the query's `timeZone`. */
export interface CalendarEventFilterCondition {
  readonly inCalendar?: string
  readonly after?: LocalDateTime
  readonly before?: LocalDateTime
  readonly text?: string
  readonly title?: string
  readonly description?: string
  readonly location?: string
  readonly owner?: string
  readonly participant?: string
  readonly uid?: string
}

/** §5.11 extra `CalendarEvent/query` arguments. With `expandRecurrences` the filter must be one condition with both bounds. */
export interface CalendarEventQueryArgs {
  readonly expandRecurrences?: boolean
  readonly timeZone?: TimeZoneId
}

/** §5.11.2: `id`, `uid` and `start` MUST, `created`/`updated` SHOULD. */
export type CalendarEventSortProperty = 'id' | 'uid' | 'start' | 'created' | 'updated'

/** §5.13. */
export interface CalendarEventParseArgs {
  readonly accountId: string
  readonly blobIds: readonly string[]
  readonly properties?: readonly string[] | null
}

export interface CalendarEventParseResponse {
  readonly accountId: string
  readonly parsed: { readonly [blobId: string]: readonly CalendarEvent[] } | null
  readonly notFound: readonly string[] | null
  readonly notParsable: readonly string[] | null
}

/** §3. */
export interface ParticipantIdentity {
  readonly id: string
  readonly name: string
  readonly calendarAddress: string
  readonly isDefault: boolean
}

/** §3.3 extra `ParticipantIdentity/set` argument. */
export interface ParticipantIdentitySetArgs {
  readonly onSuccessSetIsDefault?: string | null
}

/** §7 `changedBy`. */
export interface NotificationPerson {
  readonly name: string
  readonly email: string | null
  readonly principalId: string | null
  readonly calendarAddress: string | null
}

/** §7: only destroy is allowed in `/set`. */
export interface CalendarEventNotification {
  readonly id: string
  readonly created: UTCDateTime
  readonly changedBy: NotificationPerson
  readonly comment: string | null
  readonly type: 'created' | 'updated' | 'destroyed'
  readonly calendarEventId: string
  readonly isDraft?: boolean
  readonly event: JSCalendarEvent
  readonly eventPatch?: PatchObject
}

/** §7.4.1. */
export interface CalendarEventNotificationFilterCondition {
  readonly after?: UTCDateTime | null
  readonly before?: UTCDateTime | null
  readonly type?: CalendarEventNotification['type']
  readonly calendarEventIds?: readonly string[] | null
}

/** §6.4: pushed as the `CalendarAlert` pseudo-type (`calendarAlert` event on EventSource). */
export interface CalendarAlert {
  readonly '@type': 'CalendarAlert'
  readonly accountId: string
  readonly calendarEventId: string
  readonly uid: string
  readonly recurrenceId: LocalDateTime | null
  readonly alertId: string
}

/** §2.2. */
export interface GetAvailabilityArgs {
  readonly accountId: string
  readonly id: string
  readonly utcStart: UTCDateTime
  readonly utcEnd: UTCDateTime
  readonly showDetails?: boolean
  readonly eventProperties?: readonly string[] | null
}

export interface BusyPeriod {
  readonly utcStart: UTCDateTime
  readonly utcEnd: UTCDateTime
  readonly busyStatus?: 'confirmed' | 'tentative' | 'unavailable'
  readonly event: CalendarEvent | null
  readonly accountId: string | null
}

export interface GetAvailabilityResponse {
  readonly list: readonly BusyPeriod[]
}

/** §10.8 method errors and SetErrors, beside RFC 8620's. */
export type JmapCalendarsError =
  /** `Calendar/set` destroy of a calendar with events without `onDestroyRemoveEvents`. */
  | 'calendarHasEvent'
  /** `sendSchedulingMessages` with a participant the server cannot reach. */
  | 'noSupportedScheduleMethods'
  /** `expandRecurrences` over more than `maxExpandedQueryDuration`. */
  | 'expandDurationTooLarge'
  | 'cannotCalculateOccurrences'
