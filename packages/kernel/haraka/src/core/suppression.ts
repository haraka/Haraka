import type { TenantId } from './ids.ts'
import { createServiceRef } from './services.ts'
import type { Cancellable } from './signal.ts'

/** Why mail to an address or domain is suppressed. */
export type SuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual'

/** One suppression list entry. Each tenant has its own list; `null` is the install's own (no tenant). */
export interface SuppressionEntry {
  readonly tenant: TenantId | null
  /** A lower-cased address (`user@example.com`), or a domain (`example.com`), which covers every address in it. */
  readonly target: string
  readonly reason: SuppressionReason
  /** Who added it: `admin`, `import`, `bounce`, `fbl`, `unsubscribe`, or an application's own name. */
  readonly source: string
  /** Epoch ms. */
  readonly created: number
  /** Epoch ms after which the entry no longer applies; null: never. */
  readonly expires: number | null
}

export interface SuppressionInput {
  readonly tenant: TenantId | null
  /** An address or a domain; matched without regard to case. */
  readonly target: string
  readonly reason: SuppressionReason
  readonly source: string
  readonly expires?: number | null
}

export interface SuppressionQuery {
  readonly tenant: TenantId | null
  readonly reason?: SuppressionReason
  /** Targets containing this text. */
  readonly search?: string
  /** The `next` of the previous page. */
  readonly after?: string
  /** At most this many entries; the store caps it. */
  readonly limit?: number
}

export interface SuppressionPage {
  readonly entries: readonly SuppressionEntry[]
  /** Pass as `after` for the next page; null on the last page. */
  readonly next: string | null
}

/**
 * The per-tenant suppression list: addresses and domains mail is no longer sent to. SMTP checks it at RCPT for
 * relayed mail, injection before queueing; bounces, feedback-loop complaints and one-click unsubscribes add to it.
 */
export interface SuppressionList {
  /**
   * For each address, the entry that suppresses it for `tenant` (the address's own entry, else its domain's), or
   * null. Expired entries do not count.
   */
  check(
    tenant: TenantId | null,
    addresses: readonly string[],
    signal?: Cancellable,
  ): Promise<readonly (SuppressionEntry | null)[]>
  /** Adds the entry, or replaces the tenant's entry for the same target. */
  add(input: SuppressionInput, signal?: Cancellable): Promise<SuppressionEntry>
  /** True when the tenant had an entry for `target`. */
  remove(tenant: TenantId | null, target: string, signal?: Cancellable): Promise<boolean>
  list(query: SuppressionQuery, signal?: Cancellable): Promise<SuppressionPage>
  /**
   * What a suppressed recipient gets (suppression.ini `[main] action`): `reject` refuses it (SMTP 550 5.7.1),
   * `drop` accepts it and sends it nowhere.
   */
  readonly action: 'reject' | 'drop'
  /**
   * The RFC 8058 one-click unsubscribe URL for `address` (for `List-Unsubscribe`, with
   * `List-Unsubscribe-Post: List-Unsubscribe=One-Click`): a POST to it adds an `unsubscribe` entry.
   */
  unsubscribeUrl(tenant: TenantId | null, address: string): string
  /** The tenant and address of an `unsubscribeUrl` this server minted, whatever its origin; null for any other URL. */
  unsubscribeTarget(url: string): { readonly tenant: TenantId | null; readonly address: string } | null
}

export const suppressionListRef = createServiceRef<SuppressionList>('core.suppression')

/** The mailing lists' VERP bounce addresses: each member's copy has its own (`team+bounces-<token>@`). */
export interface ListBounces {
  /** The list's tenant and the member a bounce address of this server names; null for any other address. */
  bounceTarget(
    address: string,
    signal?: Cancellable,
  ): Promise<{ readonly tenant: TenantId | null; readonly address: string } | null>
}

export const listBouncesRef = createServiceRef<ListBounces>('core.list-bounces')
