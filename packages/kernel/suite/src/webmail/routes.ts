import { type CalendarView, VIEWS } from './cal/layout.ts'
import { safeDecode } from './format.ts'
import type { Id } from './jmap/types.ts'

/**
 * Hash routes, so the server serves one page and reloads and links keep the view. Mail, calendar and contacts in
 * another account (RFC 9670 §1.4) carry it: `#/account/<accountId>/mailbox/…`.
 */
export type Route = (
  | { readonly kind: 'mail'; readonly mailboxId: Id | null; readonly search: string; readonly thread: Id | null }
  | { readonly kind: 'settings'; readonly tab: string }
  | { readonly kind: 'scheduled' }
  /** `date` is `YYYY-MM-DD`, empty for today. */
  | { readonly kind: 'calendar'; readonly view: CalendarView; readonly date: string }
  | { readonly kind: 'contacts'; readonly card: Id | null }
  /** `folder` is null at the top level; ids, never names, so a rename keeps the link. */
  | {
      readonly kind: 'files'
      readonly place: 'folder' | 'trash' | 'shared'
      readonly folder: Id | null
      readonly node: Id | null
    }
) & { readonly account?: Id }

export function parseRoute(hash: string): Route {
  const all = hash.replace(/^#\/?/, '').split('/').map(safeDecode)
  if (all[0] === 'account' && all[1]) {
    const inner = parseParts(all.slice(2))
    return inner.kind === 'settings' || inner.kind === 'scheduled' ? inner : { ...inner, account: all[1] }
  }
  return parseParts(all)
}

function parseParts(parts: readonly string[]): Route {
  const thread = parts[2] === 'thread' ? (parts[3] ?? null) : null
  if (parts[0] === 'settings') return { kind: 'settings', tab: parts[1] ?? '' }
  if (parts[0] === 'scheduled') return { kind: 'scheduled' }
  if (parts[0] === 'calendar') {
    const view = VIEWS.find((v) => v === parts[1]) ?? 'week'
    return { kind: 'calendar', view, date: isRealDate(parts[2] ?? '') ? (parts[2] as string) : '' }
  }
  if (parts[0] === 'contacts') return { kind: 'contacts', card: parts[1] || null }
  if (parts[0] === 'files') return filesRoute(parts.slice(1))
  if (parts[0] === 'search') return { kind: 'mail', mailboxId: null, search: parts[1] ?? '', thread }
  if (parts[0] === 'mailbox') return { kind: 'mail', mailboxId: parts[1] || null, search: '', thread }
  return { kind: 'mail', mailboxId: null, search: '', thread: null }
}

/** `Date.UTC` rolls `2027-13-45` over into 2028, so the date must survive a round trip. */
function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [year, month, day] = s.split('-').map(Number) as [number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function filesRoute(parts: readonly string[]): Route {
  const [place, ...rest] = parts
  const at = (after: readonly string[]): Id | null => (after[0] === 'node' ? after[1] || null : null)
  if (place === 'folder') return { kind: 'files', place: 'folder', folder: rest[0] || null, node: at(rest.slice(1)) }
  if (place === 'trash') return { kind: 'files', place: 'trash', folder: null, node: at(rest) }
  if (place === 'shared') return { kind: 'files', place: 'shared', folder: null, node: null }
  return { kind: 'files', place: 'folder', folder: null, node: at(parts) }
}

export function formatRoute(r: Route): string {
  const path = formatPath(r)
  return r.account === undefined
    ? path
    : `#/account/${encodeURIComponent(r.account)}${path.slice(1) === '/' ? '' : path.slice(1)}`
}

function formatPath(r: Route): string {
  if (r.kind === 'settings') return r.tab ? `#/settings/${encodeURIComponent(r.tab)}` : '#/settings'
  if (r.kind === 'scheduled') return '#/scheduled'
  if (r.kind === 'calendar') return `#/calendar/${r.view}${r.date ? `/${r.date}` : ''}`
  if (r.kind === 'contacts') return r.card ? `#/contacts/${encodeURIComponent(r.card)}` : '#/contacts'
  if (r.kind === 'files') {
    const node = r.node === null ? '' : `/node/${encodeURIComponent(r.node)}`
    if (r.place === 'shared') return '#/files/shared'
    if (r.place === 'trash') return `#/files/trash${node}`
    return `#/files${r.folder === null ? '' : `/folder/${encodeURIComponent(r.folder)}`}${node}`
  }
  const base = r.search
    ? `#/search/${encodeURIComponent(r.search)}`
    : r.mailboxId
      ? `#/mailbox/${encodeURIComponent(r.mailboxId)}`
      : '#/'
  if (r.thread === null) return base
  return `${base === '#/' ? '#/mailbox/' : base}/thread/${encodeURIComponent(r.thread)}`
}
