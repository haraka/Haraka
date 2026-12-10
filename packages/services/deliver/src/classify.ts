import type { JsonValue } from '@haraka/core'
import type { QueueItem } from '@haraka/queue'

type Notes = QueueItem['notes']

const field = (notes: Notes, key: string, name: string): JsonValue | undefined => {
  const v = notes[key]
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Readonly<Record<string, JsonValue>>)[name]
    : undefined
}

/**
 * The built-in junk test over the transaction notes the queue kept: `notes.spam` (true or a reason), v3
 * spamassassin's `notes.spamassassin.flag === 'Yes'`, or `notes.rspamd.is_spam`. Returns the reason, or null.
 */
export function junkReason(item: QueueItem): string | null {
  const n = item.notes
  if (n.spam === true) return 'spam'
  if (typeof n.spam === 'string' && n.spam !== '') return n.spam
  if (field(n, 'spamassassin', 'flag') === 'Yes') return 'spamassassin'
  if (field(n, 'rspamd', 'is_spam') === true) return 'rspamd'
  return null
}
