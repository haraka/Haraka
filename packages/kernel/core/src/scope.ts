import type { DomainName, ListenerName, PluginName, TenantId } from './ids.ts'
import type { OnError } from './error-policy.ts'

/**
 * Narrowest last: server → listener → tenant → sender | domain → account (00 §4.3, 07 §4.1).
 * `sender` and `domain` apply to every phase (00 §9.6); `account` applies once a session is authenticated
 * (IMAP/POP3/JMAP) or a recipient resolved to an account (delivery step).
 */
export type ScopeKind = 'server' | 'listener' | 'tenant' | 'domain' | 'sender' | 'account'

export interface ScopeRef {
  readonly kind: ScopeKind
  /** `*` for server; listener name; tenant id; domain; account id. */
  readonly name: string
}

/** One line of `config/plugins`: the plugin, the section it sits in, and its inline `key=value` args. */
export interface PluginBinding {
  readonly plugin: PluginName
  readonly scope: ScopeRef
  readonly args: Readonly<Record<string, string>>
  /** Line order in config/plugins; legacy and native plugins interleave by it (00 §5.1). */
  readonly position: number
  readonly legacy: boolean
  readonly on_error?: OnError
  readonly timeout_ms?: number
}

/** The parsed `config/plugins` file. v3 syntax (one name per line) is the `[server]` section. */
export interface PluginsFile {
  readonly bindings: readonly PluginBinding[]
}

/** The scopes active for one session, transaction or recipient, broadest first. */
export interface ResolvedScope {
  readonly chain: readonly ScopeRef[]
  readonly listener: ListenerName
  readonly tenant: TenantId | null
  readonly sender: DomainName | null
  /** The transaction's one recipient scope group (00 §9.6). */
  readonly recipientDomain: DomainName | null
}

/**
 * One hook chain as the kernel flattened it at boot, per listener and scope group. `haraka --explain` prints these.
 * A RCPT whose group has a different plan for any later hook than the transaction's group gets 452 4.5.3.
 */
export interface ChainPlan {
  readonly hook: string
  readonly scope: ResolvedScope
  readonly entries: readonly {
    readonly plugin: PluginName
    readonly legacy: boolean
    readonly binding: PluginBinding
  }[]
}
