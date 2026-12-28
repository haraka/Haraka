import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import type { SpecialUse } from '#store'

export type PolicyScope =
  | { readonly type: 'install' }
  | { readonly type: 'tenant'; readonly tenant: TenantId }
  | { readonly type: 'principal'; readonly principal: PrincipalId; readonly name: string }

/** Which mailboxes a policy covers: every one, those with a special use (RFC 6154), or one by its full name. */
export type MailboxSelector =
  | { readonly type: 'all' }
  | { readonly type: 'role'; readonly role: SpecialUse }
  | { readonly type: 'name'; readonly name: string }

export interface Policy {
  readonly id: string
  readonly scope: PolicyScope
  readonly mailbox: MailboxSelector
  /** Messages saved longer ago than this are deleted. */
  readonly days: number
  /** Write each message to the archive store (`.eml` and a manifest) before deleting it. */
  readonly archive: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export type HoldScope =
  | { readonly type: 'tenant'; readonly tenant: TenantId }
  | { readonly type: 'principal'; readonly principal: PrincipalId; readonly account: AccountId; readonly name: string }

export interface Hold {
  readonly id: string
  readonly scope: HoldScope
  readonly reason: string
  readonly createdAt: number
  readonly createdBy: string
  readonly releasedAt: number | null
  readonly releasedBy: string | null
}

export type AuditAction =
  | 'policy-create'
  | 'policy-update'
  | 'policy-delete'
  | 'hold-create'
  | 'hold-release'
  | 'held-purge'
  | 'export'
  | 'export-download'
  | 'run'

export interface AuditEvent {
  readonly id: string
  readonly at: number
  /** `admin-token`, an operator's name, or `retention` for the scheduled job. */
  readonly actor: string
  readonly action: AuditAction
  /** The policy, hold or export id, or the account. */
  readonly target: string
  readonly detail: string
}

export interface ExportRecord {
  readonly id: string
  readonly principal: PrincipalId
  readonly name: string
  readonly account: AccountId
  readonly status: 'running' | 'done' | 'failed'
  readonly createdAt: number
  readonly createdBy: string
  /** Moves on as the export runs; a `running` export whose `updatedAt` stopped was cut off by a restart. */
  readonly updatedAt: number
  readonly messages: number
  readonly objects: number
  readonly held: number
  readonly bytes: number
  readonly error: string | null
  /** The archive store location of `manifest.json` and the files. */
  readonly location: string
}

export interface RunItem {
  readonly account: AccountId
  readonly mailbox: string
  readonly policy: string
  readonly messages: number
  readonly bytes: number
}

export interface RunReport {
  readonly id: string
  readonly trigger: 'schedule' | 'admin'
  readonly dryRun: boolean
  readonly startedAt: number
  readonly finishedAt: number
  readonly accounts: number
  /** Deleted, or with `dryRun` the number that would be. */
  readonly messages: number
  readonly bytes: number
  readonly archived: number
  /** Accounts on hold: nothing of theirs was deleted. */
  readonly held: number
  /** Copies kept by released holds, deleted. */
  readonly heldCopiesPurged: number
  readonly tombstones: number
  /** Per account and mailbox, at most `RUN_ITEMS` of them. */
  readonly items: readonly RunItem[]
  readonly errors: readonly string[]
}

/** A run as `POST /runs` starts it, and as `GET /runs/<id>` shows it until it ends. */
export interface RunStarted {
  readonly id: string
  readonly status: 'running'
  readonly trigger: RunReport['trigger']
  readonly dryRun: boolean
  readonly startedAt: number
}

/** `GET /runs/<id>`: running, ended with its report, or failed outright (no report). */
export type RunState =
  | RunStarted
  | (RunReport & { readonly status: 'done' })
  | { readonly id: string; readonly status: 'failed'; readonly error: string }

export const RUN_ITEMS = 1000
export const MAX_DAYS = 36_500

/** A 400 answer of the admin API. */
export class InvalidInput extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const ROLES: ReadonlySet<string> = new Set<SpecialUse>([
  '\\All',
  '\\Archive',
  '\\Drafts',
  '\\Flagged',
  '\\Junk',
  '\\Sent',
  '\\Trash',
  '\\Important',
  '\\Snoozed',
  '\\Scheduled',
  '\\Memos',
])

function text(v: unknown, what: string, max = 256): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max)
    throw new InvalidInput(`${what}: 1 to ${max} characters`)
  return v.trim()
}

/** The scope of a policy as given; principals are resolved by the caller. */
export function parseScope(
  v: unknown,
): { type: 'install' } | { type: 'tenant'; tenant: string } | { type: 'principal'; principal: string } {
  if (!isObject(v)) throw new InvalidInput('scope: an object with a type')
  if (v.type === 'install') return { type: 'install' }
  if (v.type === 'tenant') return { type: 'tenant', tenant: text(v.tenant, 'scope.tenant') }
  if (v.type === 'principal') return { type: 'principal', principal: text(v.principal, 'scope.principal') }
  throw new InvalidInput('scope.type: install, tenant or principal')
}

export function parseSelector(v: unknown): MailboxSelector {
  if (!isObject(v)) throw new InvalidInput('mailbox: an object with a type')
  if (v.type === 'all') return { type: 'all' }
  if (v.type === 'role') {
    const role = typeof v.role === 'string' ? `\\${v.role.replace(/^\\/, '')}` : ''
    const known = [...ROLES].find((r) => r.toLowerCase() === role.toLowerCase())
    if (!known) throw new InvalidInput(`mailbox.role: one of ${[...ROLES].join(' ')}`)
    return { type: 'role', role: known as SpecialUse }
  }
  if (v.type === 'name') return { type: 'name', name: text(v.name, 'mailbox.name', 1024) }
  throw new InvalidInput('mailbox.type: all, role or name')
}

export function parsePolicyFields(v: unknown): { days: number; archive: boolean } {
  if (!isObject(v)) throw new InvalidInput('a JSON object')
  if (!Number.isInteger(v.days) || (v.days as number) < 1 || (v.days as number) > MAX_DAYS)
    throw new InvalidInput(`days: an integer from 1 to ${MAX_DAYS}`)
  if (v.archive !== undefined && typeof v.archive !== 'boolean') throw new InvalidInput('archive: true or false')
  return { days: v.days as number, archive: v.archive === true }
}

export const parseReason = (v: unknown) => text(isObject(v) ? v.reason : undefined, 'reason', 1024)

export const sameScope = (a: PolicyScope, b: PolicyScope) =>
  a.type === b.type &&
  (a.type === 'install' ||
    (a.type === 'tenant' && a.tenant === (b as typeof a).tenant) ||
    (a.type === 'principal' && a.principal === (b as typeof a).principal))
export const sameSelector = (a: MailboxSelector, b: MailboxSelector) =>
  a.type === b.type &&
  (a.type === 'all' ||
    (a.type === 'role' && a.role === (b as typeof a).role) ||
    (a.type === 'name' && a.name === (b as typeof a).name))
