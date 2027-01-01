import { collator, currentLocale } from 'haraka/i18n'
import type { Id, Mailbox } from '../jmap/types.ts'

const ROLE_ORDER = ['inbox', 'snoozed', 'drafts', 'sent', 'archive', 'junk', 'trash']

export interface MailboxNode {
  readonly mailbox: Mailbox
  readonly depth: number
  /** `Parent/Child`, as `in:` accepts it. */
  readonly path: string
}

const rank = (m: Mailbox): number => {
  const i = ROLE_ORDER.indexOf(m.role ?? '')
  return i === -1 ? ROLE_ORDER.length : i
}

const compare = (a: Mailbox, b: Mailbox): number =>
  rank(a) - rank(b) || a.sortOrder - b.sortOrder || collator(currentLocale()).compare(a.name, b.name)

/** Depth-first sidebar order: role folders first in a fixed order, then by sortOrder and name (RFC 8621 §2). */
export function mailboxTree(mailboxes: readonly Mailbox[]): MailboxNode[] {
  const children = new Map<Id | null, Mailbox[]>()
  const ids = new Set(mailboxes.map((m) => m.id))
  for (const m of mailboxes) {
    const parent = m.parentId !== null && ids.has(m.parentId) ? m.parentId : null
    const list = children.get(parent)
    if (list === undefined) children.set(parent, [m])
    else list.push(m)
  }
  const out: MailboxNode[] = []
  const walk = (parent: Id | null, depth: number, prefix: string): void => {
    for (const m of (children.get(parent) ?? []).sort(compare)) {
      const path = prefix ? `${prefix}/${m.name}` : m.name
      out.push({ mailbox: m, depth, path })
      walk(m.id, depth + 1, path)
    }
  }
  walk(null, 0, '')
  return out
}

export function byRole(mailboxes: readonly Mailbox[], role: string): Mailbox | undefined {
  return mailboxes.find((m) => m.role === role)
}

/** Resolves an `in:` value: a role, a path or a bare name, case-insensitively. */
export function findMailbox(tree: readonly MailboxNode[], name: string): Id | undefined {
  const n = name.toLowerCase()
  return (
    tree.find((t) => t.mailbox.role === n)?.mailbox.id ??
    tree.find((t) => t.path.toLowerCase() === n)?.mailbox.id ??
    tree.find((t) => t.mailbox.name.toLowerCase() === n)?.mailbox.id
  )
}

/** Mailboxes a drop or "move to" may target: not the source, and not a descendant of a moved mailbox. */
export function isDescendant(mailboxes: readonly Mailbox[], id: Id, ancestor: Id): boolean {
  const byId = new Map(mailboxes.map((m) => [m.id, m]))
  for (let m = byId.get(id); m !== undefined; m = m.parentId === null ? undefined : byId.get(m.parentId)) {
    if (m.parentId === ancestor) return true
  }
  return false
}
