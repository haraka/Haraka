import { type ApiClient, ApiError, seg } from './api.ts'
import { adminRetention } from './retention.i18n.ts'
import { formatBytes } from './validate.ts'

export type PolicyScope =
  | { readonly type: 'install' }
  | { readonly type: 'tenant'; readonly tenant: string }
  | { readonly type: 'principal'; readonly principal: string; readonly name?: string }

export type MailboxSelector =
  | { readonly type: 'all' }
  | { readonly type: 'role'; readonly role: string }
  | { readonly type: 'name'; readonly name: string }

export interface Policy {
  readonly id: string
  readonly scope: PolicyScope
  readonly mailbox: MailboxSelector
  readonly days: number
  readonly archive: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

export interface Hold {
  readonly id: string
  readonly scope:
    | { readonly type: 'tenant'; readonly tenant: string }
    | { readonly type: 'principal'; readonly principal: string; readonly name: string }
  readonly reason: string
  readonly createdAt: number
  readonly createdBy: string
  readonly releasedAt: number | null
  readonly releasedBy: string | null
}

export interface RunReport {
  readonly id: string
  readonly trigger: 'schedule' | 'admin'
  readonly dryRun: boolean
  readonly startedAt: number
  readonly finishedAt: number
  readonly accounts: number
  readonly messages: number
  readonly bytes: number
  readonly archived: number
  readonly held: number
  readonly heldCopiesPurged: number
  readonly tombstones: number
  readonly items: readonly { account: string; mailbox: string; policy: string; messages: number; bytes: number }[]
  readonly errors: readonly string[]
}

export interface ExportRecord {
  readonly id: string
  readonly name: string
  readonly status: 'running' | 'done' | 'failed'
  readonly createdAt: number
  readonly createdBy: string
  readonly updatedAt: number
  readonly messages: number
  readonly objects: number
  readonly held: number
  readonly bytes: number
  readonly error: string | null
  readonly location: string
}

export interface AuditEvent {
  readonly id: string
  readonly at: number
  readonly actor: string
  readonly action: string
  readonly target: string
  readonly detail: string
}

export interface RetentionStatus {
  readonly archive: string
  readonly intervalMs: number
  readonly tombstoneMaxAgeMs: number
  readonly running: boolean
  readonly lastRun: RunReport | null
  readonly nextRunAt: number | null
  readonly policies: number
  readonly activeHolds: number
}

/** How often `run()` asks whether its run has ended. */
const RUN_POLL_MS = 500

/** `/api/v1/retention` (`haraka-suite/retention`); `status()` is null when retention.ini does not enable it. */
export class RetentionApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  async status(): Promise<RetentionStatus | null> {
    try {
      return await this.#api.get<RetentionStatus>('/retention/status')
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null
      throw err
    }
  }
  policies = async (): Promise<readonly Policy[]> =>
    (await this.#api.get<{ items: Policy[] }>('/retention/policies')).items
  createPolicy = (p: PolicyInput): Promise<Policy> => this.#api.post('/retention/policies', p)
  deletePolicy = (id: string): Promise<void> => this.#api.delete(`/retention/policies/${seg(id)}`)
  holds = async (): Promise<readonly Hold[]> => (await this.#api.get<{ items: Hold[] }>('/retention/holds')).items
  placeHold = (scope: HoldInput['scope'], reason: string): Promise<Hold> =>
    this.#api.post('/retention/holds', { scope, reason })
  releaseHold = (id: string): Promise<Hold> => this.#api.post(`/retention/holds/${seg(id)}/release`)
  /** Starts a run and follows it to its end: its report, or an error saying how it failed. */
  async run(dryRun: boolean): Promise<RunReport> {
    const { id } = await this.#api.post<{ id: string }>('/retention/runs', { dryRun })
    for (;;) {
      const r = await this.#api.get<
        (RunReport & { status: 'done' }) | { status: 'running' } | { status: 'failed'; error: string }
      >(`/retention/runs/${seg(id)}`)
      if (r.status === 'done') return r
      if (r.status === 'failed') throw new Error(adminRetention.t('runs.failed', { error: r.error }))
      await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS))
    }
  }
  runs = async (): Promise<readonly RunReport[]> =>
    (await this.#api.get<{ items: RunReport[] }>('/retention/runs')).items
  exports = async (): Promise<readonly ExportRecord[]> =>
    (await this.#api.get<{ items: ExportRecord[] }>('/retention/exports')).items
  /** A finished export as a tar archive, relative to the API base. */
  exportDownloadPath = (id: string): string => `/retention/exports/${seg(id)}/download`
  startExport = (principal: string): Promise<ExportRecord> => this.#api.post('/retention/exports', { principal })
  audit = async (): Promise<readonly AuditEvent[]> =>
    (await this.#api.get<{ items: AuditEvent[] }>('/retention/audit')).items
}

export interface PolicyInput {
  readonly scope: { type: 'install' } | { type: 'tenant'; tenant: string } | { type: 'principal'; principal: string }
  readonly mailbox: MailboxSelector
  readonly days: number
  readonly archive: boolean
}

export interface HoldInput {
  readonly scope: { type: 'tenant'; tenant: string } | { type: 'principal'; principal: string }
}

/** The policy form's fields → the API body, or a sentence saying what to fix. */
export function policyFromForm(f: Readonly<Record<string, string>>): PolicyInput | string {
  const target = f.target?.trim() ?? ''
  const scope =
    f.scope === 'tenant'
      ? { type: 'tenant' as const, tenant: target }
      : f.scope === 'principal'
        ? { type: 'principal' as const, principal: target }
        : { type: 'install' as const }
  if (scope.type !== 'install' && target === '') return adminRetention.t('problem.target')
  const which = f.mailboxValue?.trim() ?? ''
  const mailbox: MailboxSelector =
    f.mailbox === 'all'
      ? { type: 'all' }
      : f.mailbox === 'name'
        ? { type: 'name', name: which }
        : { type: 'role', role: f.mailbox ?? '' }
  if (mailbox.type === 'name' && which === '') return adminRetention.t('problem.mailboxName')
  const days = Number(f.days)
  if (!Number.isInteger(days) || days < 1) return adminRetention.t('problem.days')
  return { scope, mailbox, days, archive: f.archive === 'on' }
}

export const scopeText = (s: PolicyScope | Hold['scope']): string =>
  s.type === 'install'
    ? adminRetention.t('scope.everyone')
    : s.type === 'tenant'
      ? adminRetention.t('scope.tenantName', { id: s.tenant })
      : (s.name ?? s.principal)

/** The special-use mailboxes a policy can name: the value the API takes, and the key of its name. */
export const ROLES = [
  { value: 'Trash', key: 'role.trash' },
  { value: 'Junk', key: 'role.junk' },
  { value: 'Sent', key: 'role.sent' },
  { value: 'Drafts', key: 'role.drafts' },
  { value: 'Archive', key: 'role.archive' },
] as const

const OTHER_ROLES = {
  All: 'role.all',
  Flagged: 'role.flagged',
  Important: 'role.important',
  Snoozed: 'role.snoozed',
  Scheduled: 'role.scheduled',
  Memos: 'role.memos',
} as const

/** The name of a special-use mailbox in the language on screen; one this UI does not know shows as the server writes it. */
export function roleName(role: string): string {
  const bare = role.replace(/^\\/, '')
  const known = ROLES.find((r) => r.value === bare)
  const key =
    known?.key ?? (Object.hasOwn(OTHER_ROLES, bare) ? OTHER_ROLES[bare as keyof typeof OTHER_ROLES] : undefined)
  return key === undefined ? bare : adminRetention.t(key)
}

/** `Trash (special use)`: the name of the role, with what makes it one. */
export const roleText = (role: string): string => adminRetention.t('mailbox.special', { role: roleName(role) })

export const mailboxText = (m: MailboxSelector): string =>
  m.type === 'all' ? adminRetention.t('mailbox.all') : m.type === 'role' ? roleText(m.role) : m.name

/** One line for a run report: what it deleted (or would), archived, skipped. */
export function runSummary(r: RunReport): string {
  const t = adminRetention.t
  const size = formatBytes(r.bytes)
  const deleted = t(r.dryRun ? 'summary.wouldDelete' : 'summary.deleted', { count: r.messages, size })
  const accounts = t('summary.inAccounts', { count: r.accounts })
  const parts = [`${deleted} ${accounts}`]
  if (r.archived) parts.push(t('summary.archived', { count: r.archived }))
  if (r.held) parts.push(t('summary.held', { count: r.held }))
  if (r.tombstones) parts.push(t('summary.tombstones', { count: r.tombstones }))
  if (r.errors.length) parts.push(t('summary.errors', { count: r.errors.length }))
  return parts.join(', ')
}
