import { currentLocale } from 'haraka/i18n'
import { dateFormatter } from '../format.ts'

/** Local ms are wall-clock times of the display zone, so they are formatted as if they were UTC. */
const utc = (options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat => dateFormatter({ timeZone: 'UTC', ...options })

export const timeText = (ms: number): string => utc({ hour: 'numeric', minute: '2-digit' }).format(ms)
/** fr-CA pads a lone hour (`09 h`); the OQLF writes `9 h`. */
export const hourText = (ms: number): string => {
  const text = utc({ hour: 'numeric' }).format(ms)
  return currentLocale() === 'fr-CA' && text.startsWith('0') ? text.slice(1) : text
}
export const dayShort = (ms: number): string => utc({ weekday: 'short' }).format(ms)
export const dayFull = (ms: number): string => utc({ weekday: 'long', day: 'numeric', month: 'long' }).format(ms)
export const dateShort = (ms: number): string =>
  utc({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(ms)
export const fullDate = (ms: number): string => utc({ dateStyle: 'full' }).format(ms)
export const monthYear = (ms: number): string => utc({ month: 'long', year: 'numeric' }).format(ms)
export const alertWhen = (ms: number, allDay: boolean): string =>
  utc({
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(allDay ? {} : { hour: 'numeric', minute: '2-digit' }),
  }).format(ms)

/** The name of a weekday (0 = Sunday) in the app's language. 2000-01-02 was a Sunday. */
export const weekdayName = (weekday: number, style: 'long' | 'short' | 'narrow' = 'long'): string =>
  utc({ weekday: style }).format(Date.UTC(2000, 0, 2 + weekday))

/** The name of a month (0 = January) in the app's language. */
export const monthName = (month: number): string => utc({ month: 'long' }).format(Date.UTC(2000, month, 1))
