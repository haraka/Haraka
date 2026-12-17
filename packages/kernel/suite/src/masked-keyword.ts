/**
 * The keyword delivery sets on mail taken at a masked address (`$masked.<id>`): readers name the address by it, also
 * when the message does not show it (Bcc, a list).
 */
export const MASKED_KEYWORD_PREFIX = '$masked.'

export const maskedKeyword = (id: string): string => `${MASKED_KEYWORD_PREFIX}${id}`

/** The masked address id a message's keywords name, or null. */
export function maskedIdOf(keywords: Readonly<Record<string, boolean>> | undefined): string | null {
  for (const k of Object.keys(keywords ?? {}))
    if (k.startsWith(MASKED_KEYWORD_PREFIX)) return k.slice(MASKED_KEYWORD_PREFIX.length)
  return null
}
