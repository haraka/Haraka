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

/**
 * Where the owner joins the event's video call: a booking's own `video` location, else the first one. Only http(s)
 * URIs: the result becomes a link's `href`.
 */
export function joinLink(event: Pick<CalendarEvent, 'virtualLocations'>): string | null {
  const all = Object.entries(event.virtualLocations ?? {})
  const own = all.find(([id]) => id === 'video')?.[1].uri
  if (webUrl(own)) return own
  return all.map(([, v]) => v.uri).find(webUrl) ?? null
}
