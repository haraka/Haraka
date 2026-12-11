import { StoreError } from './errors.ts'

export const DELIMITER = '/'
const MAX_NAME_BYTES = 1024

/**
 * Validates a mailbox name and returns its stored form. INBOX is case-insensitive (RFC 9051 §5.1), so a first
 * segment spelled any way becomes `INBOX`. List wildcards and empty segments are refused.
 */
export function normalizeMailboxName(name: string): string {
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) throw new StoreError('STORE_LIMIT', 'mailbox name too long')
  const segments = name.split(DELIMITER)
  if (segments.some((s) => s === '' || [...s].some((c) => c < ' ' || c === '\x7f' || c === '*' || c === '%')))
    throw new StoreError('STORE_CANNOT', `invalid mailbox name ${JSON.stringify(name)}`)
  if ((segments[0] as string).toUpperCase() === 'INBOX') segments[0] = 'INBOX'
  return segments.join(DELIMITER)
}

/** `a/b/c` → `['a', 'a/b']` */
export function ancestorNames(name: string): string[] {
  const segments = name.split(DELIMITER)
  return segments.slice(1).map((_, i) => segments.slice(0, i + 1).join(DELIMITER))
}

export function parentName(name: string): string | null {
  const at = name.lastIndexOf(DELIMITER)
  return at < 0 ? null : name.slice(0, at)
}

export function isWithin(name: string, ancestor: string): boolean {
  return name.startsWith(ancestor + DELIMITER)
}
