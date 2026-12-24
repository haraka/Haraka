import { calendarText as cal } from './calendar.i18n.ts'
import { findUrls } from './link-text.ts'
import { meetingProvider } from './meeting-hosts.ts'
import type { CalendarEvent } from './types.ts'

const webUrl = (uri: string | undefined): uri is string => {
  if (uri === undefined) return false
  try {
    const { protocol } = new URL(uri)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

type Joinable = Pick<CalendarEvent, 'virtualLocations' | 'locations' | 'description'>

/** The first address in `text` of a known meeting provider. */
const providerUrl = (text: string | undefined): string | null =>
  findUrls(text ?? '').find(({ url }) => meetingProvider(url) !== null)?.url ?? null

/**
 * Where the owner joins the event's video call: a booking's own `video` location, else the first one. Only http(s)
 * URIs: the result becomes a link's `href`. Without one, a known provider's address in the location text, then in
 * the description: invitations from Teams, Zoom or Meet usually carry the call only there.
 */
export function joinLink(event: Joinable): string | null {
  const all = Object.entries(event.virtualLocations ?? {})
  const own = all.find(([id]) => id === 'video')?.[1].uri
  if (webUrl(own)) return own
  const virtual = all.map(([, v]) => v.uri).find(webUrl)
  if (virtual !== undefined) return virtual
  for (const location of Object.values(event.locations ?? {})) {
    const found = providerUrl(location.name)
    if (found !== null) return found
  }
  return providerUrl(event.description)
}

/** The join link with the button's text: it names the provider when the address is a known one. */
export function joinCall(event: Joinable): { href: string; label: string } | null {
  const href = joinLink(event)
  if (href === null) return null
  const provider = meetingProvider(href)
  return { href, label: provider === null ? cal.t('join.video') : cal.t('join.provider', { provider: provider.label }) }
}
