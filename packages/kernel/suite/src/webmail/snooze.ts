import { dateFormatter } from './format.ts'
import type { JmapClient } from './jmap/client.ts'
import { CAPABILITY } from './jmap/types.ts'
import { mondayMorning, saturdayMorning, thisEvening, tomorrowMorning } from './schedule.ts'
import { snooze } from './snooze.i18n.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A snooze of less than this is refused: the wake would come before the person sees the message go. */
const MIN_AHEAD_MS = 60_000

const LABEL = {
  later: 'preset.later',
  evening: 'preset.evening',
  tomorrow: 'preset.tomorrow',
  weekend: 'preset.weekend',
  nextWeek: 'preset.nextWeek',
} as const

export interface Preset {
  readonly id: keyof typeof LABEL
  readonly label: string
  readonly at: number
}

/** Fastmail's list: in three hours, 18:00, tomorrow, Saturday and Monday at 08:00 (local time). Repeated times show once. */
export function presets(now: Date): Preset[] {
  const all: [Preset['id'], number][] = [
    ['later', now.getTime() + 3 * HOUR],
    ['evening', thisEvening(now)],
    ['tomorrow', tomorrowMorning(now)],
    ['weekend', saturdayMorning(now)],
    ['nextWeek', mondayMorning(now)],
  ]
  const seen = new Set<number>()
  return all
    .toSorted((a, b) => a[1] - b[1])
    .filter(([, at]) => at > now.getTime() + MIN_AHEAD_MS && !seen.has(at) && seen.add(at))
    .map(([id, at]) => ({ id, at, label: snooze.t(LABEL[id]) }))
}

/** `8:00 AM` today, `Mon 8:00 AM` within the week, else `Jan 4, 8:00 AM` (with the year when it is not this one). */
export function untilText(at: number, now: Date): string {
  const when = new Date(at)
  const time = { hour: 'numeric', minute: '2-digit' } as const
  if (when.toDateString() === now.toDateString()) return dateFormatter(time).format(when)
  if (at - now.getTime() < 6 * DAY) return dateFormatter({ weekday: 'short', ...time }).format(when)
  const year = when.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }
  return dateFormatter({ month: 'short', day: 'numeric', ...year, ...time }).format(when)
}

/** Why `at` cannot be chosen, or null. `maxSeconds` is the server's `maxSnoozeSeconds`. */
export function snoozeProblem(at: number, now: number, maxSeconds: number): string | null {
  if (Number.isNaN(at) || at <= now + MIN_AHEAD_MS) return snooze.t('problem.past')
  if (at - now > maxSeconds * 1000) return snooze.t('problem.far', { count: Math.floor(maxSeconds / 86_400) })
  return null
}

/** The server's `maxSnoozeSeconds` for the account shown; 0 where it cannot snooze (no capability, or not the user's own account). */
export function maxSnooze(client: JmapClient): number {
  if (client.accountId !== client.ownAccountId) return 0
  const cap = client.session.accounts[client.accountId]?.accountCapabilities[CAPABILITY.snooze] as
    | { maxSnoozeSeconds?: number }
    | undefined
  return cap?.maxSnoozeSeconds ?? 0
}
