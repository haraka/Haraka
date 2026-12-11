import type { PrincipalId, TenantId } from 'haraka/core'
import type { MailboxInfo } from 'haraka-suite/store'
import type { MailboxSelector, Policy, PolicyScope } from './model.ts'

/** The account owner as policies and holds see it; null without a directory entry. */
export interface Owner {
  readonly principal: PrincipalId
  readonly tenant: TenantId | null
}

const SCOPE_RANK: Record<PolicyScope['type'], number> = { install: 1, tenant: 2, principal: 3 }
const SELECTOR_RANK: Record<MailboxSelector['type'], number> = { all: 1, role: 2, name: 3 }

const appliesTo = (scope: PolicyScope, owner: Owner | null) =>
  scope.type === 'install' ||
  (scope.type === 'tenant' && owner !== null && scope.tenant === owner.tenant) ||
  (scope.type === 'principal' && owner !== null && scope.principal === owner.principal)

const selects = (s: MailboxSelector, mb: Pick<MailboxInfo, 'name' | 'specialUse'>) =>
  s.type === 'all' ||
  (s.type === 'role' && mb.specialUse.includes(s.role)) ||
  (s.type === 'name' && (s.name === mb.name || (s.name.toUpperCase() === 'INBOX' && mb.name === 'INBOX')))

/**
 * The policy for one mailbox: the one naming the mailbox most precisely wins (name, then special use, then all
 * mailboxes), and among those the narrowest scope (principal, tenant, install). Mailbox first, so a principal's
 * "everything for 7 years" does not lift the tenant's "Trash after 30 days" from that principal's Trash.
 */
export function policyFor(
  policies: readonly Policy[],
  owner: Owner | null,
  mailbox: Pick<MailboxInfo, 'name' | 'specialUse'>,
): Policy | null {
  let best: Policy | null = null
  let rank = 0
  for (const p of policies) {
    if (!appliesTo(p.scope, owner) || !selects(p.mailbox, mailbox)) continue
    const r = SELECTOR_RANK[p.mailbox.type] * 10 + SCOPE_RANK[p.scope.type]
    if (r > rank) {
      best = p
      rank = r
    }
  }
  return best
}
