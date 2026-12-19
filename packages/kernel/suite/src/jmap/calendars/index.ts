import type { MethodSpec } from '../dispatch.ts'
import type { AccountResolver } from '../standard.ts'
import { calendarMethodsOf } from './calendar.ts'
import { CALENDARS, CALENDARS_PARSE, type CalendarLimits, DEFAULT_CALENDAR_LIMITS, eventMethods } from './events.ts'
import type { Groupware } from './gw.ts'
import { identityMethods } from './identity.ts'
import { notificationMethods } from './notification.ts'
import type { EventVideo } from './video.ts'

export { CALENDARS, CALENDARS_PARSE, type CalendarLimits, DEFAULT_CALENDAR_LIMITS } from './events.ts'
export { recordCalendarEventNotification } from './notification.ts'

/** Every draft-ietf-jmap-calendars-35 method this server offers. */
export function calendarMethods(
  resolve: AccountResolver,
  gw: Groupware,
  limits: CalendarLimits = DEFAULT_CALENDAR_LIMITS,
  video?: EventVideo,
): [string, MethodSpec][] {
  return [
    ...calendarMethodsOf(resolve, gw),
    ...eventMethods(resolve, gw, limits, video),
    ...identityMethods(resolve),
    ...notificationMethods(resolve),
  ]
}

/** draft-35 §1.5.1 account capability; `maxCalendarsPerEvent` 1. */
export const calendarsAccountCapability = (limits: CalendarLimits) => ({
  maxCalendarsPerEvent: 1,
  ...limits,
  mayCreateCalendar: true,
})

export const CALENDAR_CAPABILITIES = [CALENDARS, CALENDARS_PARSE] as const
