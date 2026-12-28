import { adminQueue } from './queue.i18n.ts'
import type { Explanation, QueueFilter, QueueItem, QueueState, Reply } from './server-api.ts'

/** An `@haraka/email-address` Address as JSON (`{ user, host, original }`), or a string. `<>` is the null sender. */
export function addressText(a: unknown): string {
  if (typeof a === 'string') return a
  if (typeof a !== 'object' || a === null) return ''
  const { user, host, original } = a as { user?: unknown; host?: unknown; original?: unknown }
  if (typeof user === 'string' && typeof host === 'string' && user !== '') return host ? `${user}@${host}` : user
  if (typeof original === 'string' && original !== '' && original !== '<>') return original.replace(/^<|>$/g, '')
  return '<>'
}

/**
 * What the list shows. The API does not mark an item being delivered (leased), so it reads as ready unless the list
 * was asked for one `state`, which every item of it then has.
 */
export function itemState(item: QueueItem, now: number, listed?: QueueState): QueueState {
  if (listed) return listed
  if (item.quarantined) return 'quarantined'
  return item.attempts > 0 && item.nextAttemptAt > now ? 'deferred' : 'ready'
}

/** The latest server reply recorded against a recipient, e.g. `451 4.4.3 DNS MX lookup ... failed`. */
export function lastError(item: QueueItem): string {
  for (const r of item.rcpts) if (r.lastReply !== undefined) return replyText(r.lastReply)
  return item.quarantined?.reason ?? ''
}

export const replyText = (r: Reply | undefined): string =>
  r === undefined ? '' : [String(r.code), r.enhanced, r.lines.join(' ')].filter(Boolean).join(' ')

export interface ExplainRow {
  readonly hook: string
  readonly plugin: string
  readonly action: string
  readonly reason: string
  readonly reply: string
}

/** The explanation's decisions as table rows, in the order they were made. */
export const explainRows = (e: Explanation): ExplainRow[] =>
  e.decisions.map((d) => ({
    hook: d.decidedBy.hook,
    plugin: d.decidedBy.plugin,
    action: d.decision.action,
    reason: d.decidedBy.reason,
    reply: replyText(d.reply),
  }))

/** A change's value for display; absent values are `—`. */
export const changeValue = (v: unknown): string =>
  v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v)

export const pendingRecipients = (item: QueueItem): string[] =>
  item.rcpts.filter((r) => r.status === 'pending' || r.status === 'deferred').map((r) => addressText(r.address))

/** The queue filter form's fields (all strings) → the API filter; blank fields are dropped. */
export function filterFromForm(form: Readonly<Record<string, string>>, now: number): QueueFilter {
  const pick = (k: string) => form[k]?.trim() || undefined
  const state = pick('state')
  const olderMinutes = Number(pick('olderThanMinutes'))
  return {
    ...(pick('class') ? { class: pick('class') } : {}),
    ...(pick('domain') ? { domain: pick('domain')?.toLowerCase() } : {}),
    ...(pick('from') ? { from: pick('from') } : {}),
    ...(pick('rcpt') ? { rcpt: pick('rcpt') } : {}),
    ...(state === 'ready' || state === 'deferred' || state === 'quarantined' || state === 'leased' ? { state } : {}),
    ...(olderMinutes > 0 ? { olderThan: now - olderMinutes * 60_000 } : {}),
  }
}

/** The notice for a queue item's removal: done, or waiting for the delivery attempt under way. */
export const removedText = (outcome: 'removed' | 'pending'): string =>
  outcome === 'pending' ? adminQueue.t('removed.pending') : adminQueue.t('removed.done')
