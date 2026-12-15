import { RE2JS } from 're2js'
import type { MailboxInfo } from '#store'

export const DELIMITER = '/'

/** reference + pattern (RFC 9051 §6.3.9), with `INBOX` case-folded where it is the first level. */
export function canonicalPattern(reference: string, pattern: string): string {
  const joined =
    reference && pattern.startsWith(DELIMITER) && reference.endsWith(DELIMITER)
      ? reference + pattern.slice(1)
      : reference + pattern
  return /^inbox(\/|$)/i.test(joined) ? `INBOX${joined.slice(5)}` : joined
}

/**
 * `*` matches anything, `%` anything but the delimiter. RE2 (linear time): the client writes the pattern and names
 * the mailboxes, and a backtracking engine takes exponential time on `*a*a*a…b` against a long name of `a`s.
 */
export function patternMatcher(pattern: string): (name: string) => boolean {
  let re = ''
  for (const ch of pattern) {
    if (ch === '*') re += '.*'
    else if (ch === '%') re += '[^/]*'
    else re += ch.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')
  }
  let compiled: RE2JS
  try {
    compiled = RE2JS.compile(re, RE2JS.DOTALL)
  } catch {
    // RE2 refuses a program over its size limit; such a pattern is far longer than any mailbox name
    return () => false
  }
  return (name) => compiled.matches(name)
}

export interface ListEntry {
  readonly name: string
  readonly mailbox: MailboxInfo | null
  readonly hasChildren: boolean
  readonly subscribed: boolean
  /** Some descendant is subscribed (RFC 5258 CHILDINFO). */
  readonly childSubscribed: boolean
}

/**
 * Every name LIST can report: each mailbox, every parent level of a mailbox or a subscription (a level with no
 * mailbox is `\NonExistent`/`\Noselect`), and subscribed names that do not exist.
 */
export function listEntries(mailboxes: readonly MailboxInfo[], subscriptions: readonly string[]): ListEntry[] {
  const byName = new Map(mailboxes.map((m) => [m.name, m]))
  const subscribed = new Set(subscriptions)
  const names = new Set<string>([...byName.keys(), ...subscribed])
  const parents = (list: Iterable<string>): Set<string> => {
    const out = new Set<string>()
    for (const name of list)
      for (let at = name.indexOf(DELIMITER); at >= 0; at = name.indexOf(DELIMITER, at + 1)) out.add(name.slice(0, at))
    return out
  }
  const mailboxParents = parents(byName.keys())
  const subscribedParents = parents(subscribed)
  for (const name of [...mailboxParents, ...subscribedParents]) names.add(name)
  const sorted = [...names].filter((n) => n !== 'INBOX').sort()
  if (names.has('INBOX')) sorted.unshift('INBOX')
  return sorted.map((name) => ({
    name,
    mailbox: byName.get(name) ?? null,
    hasChildren: mailboxParents.has(name),
    subscribed: subscribed.has(name),
    childSubscribed: subscribedParents.has(name),
  }))
}
