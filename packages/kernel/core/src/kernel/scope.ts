import type { DomainName, ListenerName, TenantId } from '../ids.ts'
import type { PluginBinding, ResolvedScope, ScopeRef } from '../scope.ts'

export const SERVER_REF: ScopeRef = Object.freeze({ kind: 'server', name: '*' })

/** The scope of server-wide hooks (`init_*`, `log`): every binding applies. */
export const SERVER_SCOPE: ResolvedScope = Object.freeze({
  chain: Object.freeze([SERVER_REF]),
  listener: '*' as ListenerName,
  tenant: null,
  sender: null,
  recipientDomain: null,
})

export interface ScopeParts {
  readonly listener: string
  readonly tenant?: string | null
  readonly sender?: string | null
  readonly recipientDomain?: string | null
  readonly account?: string | null
}

/** Broadest first: server → listener → tenant → sender → domain → account (00 §4.3). */
export function resolveScope(parts: ScopeParts): ResolvedScope {
  const chain: ScopeRef[] = [SERVER_REF, { kind: 'listener', name: parts.listener }]
  if (parts.tenant) chain.push({ kind: 'tenant', name: parts.tenant })
  if (parts.sender) chain.push({ kind: 'sender', name: parts.sender })
  if (parts.recipientDomain) chain.push({ kind: 'domain', name: parts.recipientDomain })
  if (parts.account) chain.push({ kind: 'account', name: parts.account })
  return {
    chain,
    listener: parts.listener as ListenerName,
    tenant: (parts.tenant ?? null) as TenantId | null,
    sender: (parts.sender ?? null) as DomainName | null,
    recipientDomain: (parts.recipientDomain ?? null) as DomainName | null,
  }
}

export const scopeKey = (scope: ResolvedScope): string => scope.chain.map((r) => `${r.kind}:${r.name}`).join('|')

export function bindingApplies(binding: PluginBinding, scope: ResolvedScope): boolean {
  if (binding.scope.kind === 'server' || scope === SERVER_SCOPE) return true
  return scope.chain.some((r) => r.kind === binding.scope.kind && r.name === binding.scope.name)
}
