import type { Logger } from 'haraka/core'
import type { DirectoryBackend } from 'haraka/sasl'
import type {
  AlertDetail,
  AlertItem,
  AlertStore,
  Condition,
  DomainAlert,
  PolicyTuple,
  SeenPolicy,
} from './alert-store.ts'
import type { DmarcQueries } from './store.ts'

const DAY_MS = 86_400_000
/** The window of every volume alert, and of the policy comparison. */
export const WINDOW_DAYS = 7
/** An alert closes once its condition has been false this long; a policy change closes after `WINDOW_DAYS` from opening. */
const QUIET_MS = DAY_MS
const HISTORY_DAYS = 14
const MIN_HISTORY_DAYS = 5
const NOTICE_EVERY_MS = DAY_MS
const DEBOUNCE_MS = 10 * 60_000

export interface AlertsConfig {
  readonly fail_source_messages: number
  readonly fail_share_percent: number
  readonly fail_share_min_messages: number
  readonly enforce_messages: number
  readonly stopped_days: number
  readonly notify: readonly string[]
}

const describe = (t: PolicyTuple): AlertDetail => ({ ...t })
const same = (a: PolicyTuple, b: PolicyTuple) => JSON.stringify(a) === JSON.stringify(b)

/** What is true of `domain` at `now`. */
export async function evaluate(
  store: AlertStore,
  queries: DmarcQueries,
  domain: string,
  cfg: AlertsConfig,
  now: number,
): Promise<Condition[]> {
  const since = now - WINDOW_DAYS * DAY_MS
  const out: Condition[] = []
  const warn = (kind: Condition['kind'], detail: AlertDetail, item = '') =>
    out.push({ kind, severity: 'warn', item, detail })

  const failures = (await queries.failures(domain, 1000)).filter((f) => f.receivedAt > since)
  if (failures[0]) {
    warn('unreadable-report', {
      failures: failures.length,
      reason: failures[0].reason.split(':')[0] ?? 'unknown',
      days: WINDOW_DAYS,
    })
  }

  for (const source of await store.failingSources(domain, since, cfg.fail_source_messages))
    warn('failing-source', { ip: source.ip, messages: source.messages, days: WINDOW_DAYS }, source.ip)

  const totals = await store.totals(domain, since)
  const share = totals.messages === 0 ? 0 : (totals.failing / totals.messages) * 100
  if (totals.messages >= cfg.fail_share_min_messages && share >= cfg.fail_share_percent)
    warn('failing-share', {
      share: Math.round(share * 10) / 10,
      messages: totals.messages,
      failing: totals.failing,
      days: WINDOW_DAYS,
    })
  if (totals.quarantine + totals.reject >= cfg.enforce_messages)
    warn('enforcement', {
      messages: totals.quarantine + totals.reject,
      quarantine: totals.quarantine,
      reject: totals.reject,
      days: WINDOW_DAYS,
    })

  const before = await store.policies(domain, since - WINDOW_DAYS * DAY_MS, since)
  const recent = Map.groupBy(await store.policies(domain, since, Number.MAX_SAFE_INTEGER), (s) => s.domain)
  for (const [policyDomain, seen] of recent) {
    const earlier = before.filter((b) => b.domain === policyDomain)
    const changed = seen.filter((s) => !earlier.some((b) => same(b.policy, s.policy)))
    if (earlier.length === 0 || changed.length === 0) continue
    out.push({
      kind: 'policy-change',
      severity: 'info',
      item: policyDomain,
      detail: { domain: policyDomain, previous: describe(newest(earlier)), new: describe(newest(changed)) },
    })
  }

  const quiet = now - cfg.stopped_days * DAY_MS
  const lately = await store.receipts(domain, quiet, now)
  if (lately.last === null) {
    const earlier = await store.receipts(domain, quiet - HISTORY_DAYS * DAY_MS, quiet)
    if (earlier.days >= MIN_HISTORY_DAYS)
      warn('reports-stopped', { days: cfg.stopped_days, reportDays: earlier.days, lastReportAt: earlier.last })
  }
  return out
}

const newest = (policies: readonly SeenPolicy[]): PolicyTuple =>
  policies.reduce((a, b) => (b.lastEnd > a.lastEnd ? b : a)).policy

export const closable = (now: number) => (alert: AlertItem) =>
  alert.kind === 'policy-change' ? now - alert.openedAt >= WINDOW_DAYS * DAY_MS : now - alert.lastSeenAt >= QUIET_MS

/** Mails the open alerts of a domain to the addresses; rejects when it could not queue the mail. */
export type NoticeSender = (domain: string, alerts: readonly DomainAlert[], to: readonly string[]) => Promise<void>

export interface AlertEngineOptions {
  readonly store: AlertStore
  readonly queries: DmarcQueries
  readonly directory: DirectoryBackend
  readonly log: Logger
  readonly config: () => AlertsConfig
  readonly now: () => number
  readonly notice?: NoticeSender
}

export interface AlertEngine {
  /** Evaluates `domain` now; a domain without the DMARC flag has its alerts closed. */
  evaluate(domain: string): Promise<void>
  /** After a stored report: as `evaluate`, at most once per domain in ten minutes. */
  afterReport(domain: string): Promise<void>
  /** The daily job: every domain with the flag, and every domain with an open alert. */
  evaluateAll(): Promise<void>
}

export function createAlertEngine(o: AlertEngineOptions): AlertEngine {
  const lastRun = new Map<string, number>()
  const running = new Map<string, Promise<void>>()

  async function run(domain: string): Promise<void> {
    const now = o.now()
    lastRun.set(domain, now)
    const info = await o.directory.domain(domain)
    const on = info?.kind === 'local' && info.dmarcReports === true
    const conditions = on ? await evaluate(o.store, o.queries, domain, o.config(), now) : []
    await o.store.reconcile(domain, conditions, now, on ? closable(now) : () => true)
    if (on) await notify(domain, now)
  }

  async function notify(domain: string, now: number): Promise<void> {
    const to = o.config().notify
    if (!o.notice || to.length === 0) return
    const { alerts, lastNoticeAt } = await o.store.unnoticed(domain)
    if (alerts.length === 0 || (lastNoticeAt !== null && now - lastNoticeAt < NOTICE_EVERY_MS)) return
    const open = (await o.store.alerts([domain], true)).filter((a) => a.ackedAt === null)
    await o.notice(domain, open, to)
    await o.store.markNoticed(
      alerts.map((a) => a.id),
      now,
    )
  }

  /** One evaluation of a domain at a time: two would write the same rows. */
  function serial(domain: string): Promise<void> {
    const previous = running.get(domain) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => run(domain))
    running.set(domain, next)
    const done = () => {
      if (running.get(domain) === next) running.delete(domain)
    }
    next.then(done, done)
    return next
  }

  return {
    evaluate: serial,
    async afterReport(domain) {
      const last = lastRun.get(domain)
      if (last !== undefined && o.now() - last < DEBOUNCE_MS) return
      await serial(domain)
    },
    async evaluateAll() {
      const flagged = (await o.directory.admin?.listDomains({}))?.filter((d) => d.kind === 'local' && d.dmarcReports)
      const domains = new Set([...(flagged ?? []).map((d) => d.name as string), ...(await o.store.openDomains())])
      for (const domain of domains) {
        await serial(domain).catch((err: unknown) =>
          o.log.warn(`DMARC alerts for ${domain} not evaluated: ${(err as Error).message}`),
        )
      }
    },
  }
}
