import type { CalendarEvent, Participant, ParticipantIdentity } from './types.ts'

export type Partstat = 'accepted' | 'tentative' | 'declined'

/** RFC 8984 §4.4.6 participationStatus in plain words. */
const STATUS_WORDS: Readonly<Record<string, string>> = {
  accepted: 'Accepted',
  tentative: 'Maybe',
  declined: 'Declined',
  'needs-action': 'Not answered yet',
  delegated: 'Delegated',
}

export const statusWords = (status: string | undefined): string =>
  STATUS_WORDS[status ?? 'needs-action'] ?? status ?? ''

const address = (p: Participant): string =>
  (p.calendarAddress ?? (p.email ? `mailto:${p.email}` : '')).trim().toLowerCase()

/** The user's own participant in an event: the one whose calendar address is one of their ParticipantIdentities. */
export function myParticipant(
  e: Pick<CalendarEvent, 'participants'>,
  identities: readonly ParticipantIdentity[],
): readonly [id: string, participant: Participant] | null {
  const mine = new Set(identities.map((i) => i.calendarAddress.trim().toLowerCase()))
  const found = Object.entries(e.participants ?? {}).find(([, p]) => mine.has(address(p)))
  return found ?? null
}

/** Participants other than the user: someone an invitation or update would go to. */
export function hasOthers(e: Pick<CalendarEvent, 'participants'>, identities: readonly ParticipantIdentity[]): boolean {
  const me = myParticipant(e, identities)?.[0]
  return Object.entries(e.participants ?? {}).some(([id, p]) => id !== me && address(p) !== '')
}

/**
 * What an invitation (a parsed iTIP message, RFC 5546) is beside the copy in the calendar: `cancelled` (a CANCEL),
 * `new` (no copy), `updated` (newer than the copy), `outdated` (older), or `current`.
 */
export function inviteState(
  parsed: CalendarEvent,
  stored: CalendarEvent | null,
): 'cancelled' | 'new' | 'updated' | 'outdated' | 'current' {
  if (parsed.method === 'cancel' || parsed.status === 'cancelled') return 'cancelled'
  if (stored === null) return 'new'
  const a = parsed.sequence ?? 0
  const b = stored.sequence ?? 0
  return a > b ? 'updated' : a < b ? 'outdated' : 'current'
}
