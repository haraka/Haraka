/** draft-ietf-jmap-calendars-35 and JSCalendar 2.0 shapes the webmail reads and writes; only the parts it uses. */
import type { Id } from '../jmap/types.ts'

export type Weekday = 'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su'

export interface NDay {
  readonly '@type'?: 'NDay'
  readonly day: Weekday
  readonly nthOfPeriod?: number
}

export interface RecurrenceRule {
  readonly '@type'?: 'RecurrenceRule'
  readonly frequency: 'yearly' | 'monthly' | 'weekly' | 'daily' | 'hourly' | 'minutely' | 'secondly'
  readonly interval?: number
  readonly byDay?: readonly NDay[]
  readonly byMonthDay?: readonly number[]
  readonly byMonth?: readonly string[]
  readonly bySetPosition?: readonly number[]
  readonly count?: number
  readonly until?: string
  readonly firstDayOfWeek?: Weekday
}

export interface OffsetTrigger {
  readonly '@type': 'OffsetTrigger'
  readonly offset: string
  readonly relativeTo?: 'start' | 'end'
}

export interface Alert {
  readonly '@type'?: 'Alert'
  readonly trigger: OffsetTrigger | { readonly '@type': string; readonly when?: string }
  readonly action?: string
  readonly acknowledged?: string
}

export interface Location {
  readonly '@type'?: 'Location'
  readonly name?: string
}

export interface VirtualLocation {
  readonly '@type'?: 'VirtualLocation'
  readonly name?: string
  readonly uri?: string
}

export interface Participant {
  readonly '@type'?: 'Participant'
  readonly name?: string
  readonly email?: string
  readonly calendarAddress?: string
  readonly kind?: string
  readonly role?: string
  readonly participationStatus?: string
  readonly expectReply?: boolean
}

export interface Relation {
  readonly '@type'?: 'Relation'
  readonly relation?: Readonly<Record<string, true>>
}

/** A CalendarEvent (draft-35 §5): a JSCalendar Event plus the JMAP metadata. */
export interface CalendarEvent {
  readonly id: Id
  readonly baseEventId?: Id | null
  readonly calendarIds: Readonly<Record<Id, true>>
  readonly '@type'?: 'Event'
  readonly uid?: string
  readonly title?: string
  readonly description?: string
  readonly start: string
  readonly timeZone?: string | null
  readonly duration?: string
  readonly showWithoutTime?: boolean
  readonly recurrenceId?: string | null
  readonly recurrenceRule?: RecurrenceRule | null
  readonly recurrenceOverrides?: Readonly<Record<string, Readonly<Record<string, unknown>>>> | null
  readonly locations?: Readonly<Record<string, Location>> | null
  readonly virtualLocations?: Readonly<Record<string, VirtualLocation>> | null
  readonly alerts?: Readonly<Record<string, Alert>> | null
  readonly participants?: Readonly<Record<string, Participant>> | null
  readonly relatedTo?: Readonly<Record<string, Relation>> | null
  readonly organizerCalendarAddress?: string | null
  readonly useDefaultAlerts?: boolean
  readonly isOrigin?: boolean
  readonly isDraft?: boolean
  readonly method?: string
  readonly sequence?: number
  readonly status?: string
  readonly freeBusyStatus?: string
  readonly utcStart?: string
  readonly utcEnd?: string
  /** Set by the server on an event whose video call it minted (see `VIDEO_PROPERTY`). */
  readonly 'harakamail.com:video'?: boolean
}

export interface CalendarRights {
  readonly mayReadItems: boolean
  readonly mayWriteAll: boolean
  readonly mayDelete: boolean
  readonly mayReadFreeBusy?: boolean
  readonly mayWriteOwn?: boolean
  readonly mayUpdatePrivate?: boolean
  readonly mayRSVP?: boolean
  readonly mayShare?: boolean
}

export interface Calendar {
  readonly id: Id
  readonly name: string
  readonly description?: string | null
  readonly color?: string | null
  readonly sortOrder: number
  readonly isSubscribed: boolean
  readonly isVisible: boolean
  readonly isDefault: boolean
  readonly timeZone?: string | null
  readonly myRights?: CalendarRights
}

export interface ParticipantIdentity {
  readonly id: Id
  readonly name: string
  readonly calendarAddress: string
  readonly isDefault?: boolean
}

/** draft-35 §6.4: pushed on the event source as `calendarAlert`. */
export interface CalendarAlert {
  readonly '@type': 'CalendarAlert'
  readonly accountId: Id
  readonly calendarEventId: Id
  readonly uid: string
  readonly recurrenceId: string | null
  readonly alertId: string
}
