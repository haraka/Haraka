import type { SqlDb, SqlRow, SqlValue } from '../auth/directory/sql-db.ts'
import { ALIGNED, FAILING, inDomain, newId, num, sum } from './store-sql.ts'

export const ALERT_KINDS = [
  'failing-source',
  'failing-share',
  'policy-change',
  'enforcement',
  'unreadable-report',
  'reports-stopped',
] as const
export type AlertKind = (typeof ALERT_KINDS)[number]
export type AlertSeverity = 'warn' | 'info'

/** A small JSON object the UI and the notice build their wording from; it never holds free text. */
export type AlertDetail = { readonly [key: string]: string | number | null | AlertDetail }

export interface AlertItem {
  readonly id: string
  readonly kind: AlertKind
  readonly severity: AlertSeverity
  readonly openedAt: number
  readonly lastSeenAt: number
  readonly resolvedAt: number | null
  readonly ackedAt: number | null
  readonly detail: AlertDetail
}

export interface DomainAlert extends AlertItem {
  readonly domain: string
}

/** What an evaluation found true now. `item` tells apart several of one kind (the IP of a failing source). */
export interface Condition {
  readonly kind: AlertKind
  readonly severity: AlertSeverity
  readonly item: string
  readonly detail: AlertDetail
}

export interface PolicyTuple {
  readonly p: string
  readonly sp: string
  readonly adkim: string
  readonly aspf: string
  readonly pct: number
}

/** A policy published by `domain`, last seen in a report that ended at `lastEnd`. */
export interface SeenPolicy {
  readonly domain: string
  readonly policy: PolicyTuple
  readonly lastEnd: number
}

export interface AlertQueries {
  /** Newest first. `domains`: only these; null: all. */
  alerts(domains: readonly string[] | null, open: boolean): Promise<readonly DomainAlert[]>
  /** Marks the alert acknowledged; null when `domain` has no such alert. An acknowledged alert keeps its first time. */
  ackAlert(domain: string, id: string): Promise<DomainAlert | null>
}

/** What the evaluation reads of the reports. A window is `end_at > since`; the policy and the received days are by `end_at` and `received_at`. */
export interface AlertFacts {
  /** Sources with at least `min` failing messages since `since` and no aligned message in any stored report. */
  failingSources(
    domain: string,
    since: number,
    min: number,
  ): Promise<readonly { readonly ip: string; readonly messages: number }[]>
  totals(
    domain: string,
    since: number,
  ): Promise<{
    readonly messages: number
    readonly failing: number
    readonly quarantine: number
    readonly reject: number
  }>
  /** The distinct policies per policy domain in reports that ended in (`after`, `upTo`]. */
  policies(domain: string, after: number, upTo: number): Promise<readonly SeenPolicy[]>
  /** The days (24 h blocks counted back from `upTo`) in (`after`, `upTo`] on which a report arrived, and the last arrival. */
  receipts(
    domain: string,
    after: number,
    upTo: number,
  ): Promise<{ readonly days: number; readonly last: number | null }>
}

export interface AlertState {
  /**
   * Makes `conditions` the open alerts of `domain`: a new one opens, a returned one reopens (acknowledgement and notice
   * cleared), an open one is updated. An open alert no longer true closes when `closable` says so. Returns the opened.
   */
  reconcile(
    domain: string,
    conditions: readonly Condition[],
    now: number,
    closable: (alert: AlertItem) => boolean,
  ): Promise<readonly DomainAlert[]>
  /** The domains with an open alert. */
  openDomains(): Promise<readonly string[]>
  /** Open `warn` alerts of `domain` not yet mailed or acknowledged, and when the last notice for it went out. */
  unnoticed(domain: string): Promise<{ readonly alerts: readonly DomainAlert[]; readonly lastNoticeAt: number | null }>
  markNoticed(ids: readonly string[], at: number): Promise<void>
}

export type AlertStore = AlertQueries & AlertFacts & AlertState

const asDetail = (text: unknown): AlertDetail => JSON.parse(String(text)) as AlertDetail

function alertOf(row: SqlRow): DomainAlert {
  return {
    id: String(row.id),
    domain: String(row.domain),
    kind: String(row.kind) as AlertKind,
    severity: String(row.severity) as AlertSeverity,
    openedAt: num(row.opened_at),
    lastSeenAt: num(row.last_seen_at),
    resolvedAt: row.resolved_at === null ? null : num(row.resolved_at),
    ackedAt: row.acked_at === null ? null : num(row.acked_at),
    detail: asDetail(row.detail),
  }
}

const DAY_MS = 86_400_000
/** A report that omits a tag runs under its RFC 7489 §6.3 default, so an omission is no change. */
const policyOf = (row: SqlRow): PolicyTuple => ({
  p: String(row.p),
  sp: String(row.sp ?? row.p),
  adkim: String(row.adkim ?? 'r'),
  aspf: String(row.aspf ?? 'r'),
  pct: row.pct === null ? 100 : num(row.pct),
})

export function createAlertStore(db: SqlDb, now: () => number): AlertStore {
  const from = 'FROM dmarc_records x JOIN dmarc_reports r ON r.id = x.report'
  return {
    async alerts(domains, open) {
      const params: SqlValue[] = []
      const where = [
        ...(open ? ['resolved_at IS NULL'] : []),
        ...(domains === null ? [] : [`domain IN (${domains.map((d) => `$${params.push(d)}`).join(', ')})`]),
      ]
      if (domains?.length === 0) return []
      const rows = await db.all(
        `SELECT * FROM dmarc_alerts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_at DESC, id DESC LIMIT 500`,
        params,
      )
      return rows.map(alertOf)
    },

    async ackAlert(domain, id) {
      await db.run('UPDATE dmarc_alerts SET acked_at = $1 WHERE id = $2 AND domain = $3 AND acked_at IS NULL', [
        now(),
        id,
        domain,
      ])
      const [row] = await db.all('SELECT * FROM dmarc_alerts WHERE id = $1 AND domain = $2', [id, domain])
      return row ? alertOf(row) : null
    },

    async failingSources(domain, since, min) {
      const params: SqlValue[] = []
      const scope = `${inDomain('r.domain', domain, params)} AND r.end_at > $${params.push(since)}`
      const failing = await db.all(
        `SELECT x.source_ip AS ip, ${sum(FAILING)} AS messages ${from} WHERE ${scope}
         GROUP BY x.source_ip HAVING ${sum(FAILING)} >= $${params.push(min)} ORDER BY x.source_ip`,
        params,
      )
      if (failing.length === 0) return []
      const ips = failing.map((row) => String(row.ip))
      const p2: SqlValue[] = []
      const passed = await db.all(
        `SELECT DISTINCT x.source_ip AS ip ${from}
         WHERE ${inDomain('r.domain', domain, p2)} AND ${ALIGNED} AND x.source_ip IN (${ips.map((ip) => `$${p2.push(ip)}`).join(', ')})`,
        p2,
      )
      const known = new Set(passed.map((row) => String(row.ip)))
      return failing
        .filter((row) => !known.has(String(row.ip)))
        .map((row) => ({ ip: String(row.ip), messages: num(row.messages) }))
    },

    async totals(domain, since) {
      const params: SqlValue[] = []
      const [row] = await db.all(
        `SELECT COALESCE(SUM(x.count), 0) AS messages, COALESCE(${sum(FAILING)}, 0) AS failing,
           COALESCE(${sum("x.disposition = 'quarantine'")}, 0) AS quarantine, COALESCE(${sum("x.disposition = 'reject'")}, 0) AS reject
         ${from} WHERE ${inDomain('r.domain', domain, params)} AND r.end_at > $${params.push(since)}`,
        params,
      )
      return {
        messages: num(row?.messages),
        failing: num(row?.failing),
        quarantine: num(row?.quarantine),
        reject: num(row?.reject),
      }
    },

    async policies(domain, after, upTo) {
      const params: SqlValue[] = []
      const rows = await db.all(
        `SELECT r.domain AS domain, r.p AS p, r.sp AS sp, r.adkim AS adkim, r.aspf AS aspf, r.pct AS pct, MAX(r.end_at) AS last_end
         FROM dmarc_reports r WHERE ${inDomain('r.domain', domain, params)} AND r.end_at > $${params.push(after)} AND r.end_at <= $${params.push(upTo)}
         GROUP BY r.domain, r.p, r.sp, r.adkim, r.aspf, r.pct`,
        params,
      )
      const merged = new Map<string, SeenPolicy>()
      for (const row of rows) {
        const policy = policyOf(row)
        const key = `${row.domain}\n${JSON.stringify(policy)}`
        const seen = merged.get(key)
        merged.set(key, {
          domain: String(row.domain),
          policy,
          lastEnd: Math.max(seen?.lastEnd ?? 0, num(row.last_end)),
        })
      }
      return [...merged.values()]
    },

    async receipts(domain, after, upTo) {
      const params: SqlValue[] = []
      const rows = await db.all(
        `SELECT received_at FROM dmarc_reports r WHERE ${inDomain('r.domain', domain, params)} AND r.received_at > $${params.push(after)} AND r.received_at <= $${params.push(upTo)}`,
        params,
      )
      const times = rows.map((row) => num(row.received_at))
      return {
        days: new Set(times.map((t) => Math.floor((upTo - t) / DAY_MS))).size,
        last: times.length ? Math.max(...times) : null,
      }
    },

    async reconcile(domain, conditions, now, closable) {
      return db.transaction(async (tx) => {
        const rows = (await tx.all('SELECT * FROM dmarc_alerts WHERE domain = $1', [domain])).map((row) => ({
          row,
          alert: alertOf(row),
        }))
        const opened: DomainAlert[] = []
        const present = new Set<string>()
        for (const c of conditions) {
          present.add(`${c.kind}\n${c.item}`)
          const detail = JSON.stringify(c.detail)
          const found = rows.find(({ row }) => row.kind === c.kind && row.item === c.item)
          if (!found) {
            const id = newId(now)
            await tx.run(
              `INSERT INTO dmarc_alerts (id, domain, kind, item, severity, opened_at, last_seen_at, detail)
               VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
              [id, domain, c.kind, c.item, c.severity, now, detail],
            )
            opened.push({
              id,
              domain,
              kind: c.kind,
              severity: c.severity,
              openedAt: now,
              lastSeenAt: now,
              resolvedAt: null,
              ackedAt: null,
              detail: c.detail,
            })
          } else if (found.alert.resolvedAt !== null) {
            await tx.run(
              `UPDATE dmarc_alerts SET severity = $1, opened_at = $2, last_seen_at = $2, resolved_at = NULL, acked_at = NULL,
                 notified_at = NULL, detail = $3 WHERE id = $4`,
              [c.severity, now, detail, found.alert.id],
            )
            opened.push({
              ...found.alert,
              severity: c.severity,
              openedAt: now,
              lastSeenAt: now,
              resolvedAt: null,
              ackedAt: null,
              detail: c.detail,
            })
          } else {
            await tx.run('UPDATE dmarc_alerts SET severity = $1, last_seen_at = $2, detail = $3 WHERE id = $4', [
              c.severity,
              now,
              detail,
              found.alert.id,
            ])
          }
        }
        for (const { row, alert } of rows) {
          if (alert.resolvedAt !== null || present.has(`${row.kind}\n${row.item}`) || !closable(alert)) continue
          await tx.run('UPDATE dmarc_alerts SET resolved_at = $1 WHERE id = $2', [now, alert.id])
        }
        return opened
      })
    },

    async openDomains() {
      const rows = await db.all('SELECT DISTINCT domain FROM dmarc_alerts WHERE resolved_at IS NULL ORDER BY domain')
      return rows.map((row) => String(row.domain))
    },

    async unnoticed(domain) {
      const rows = await db.all(
        `SELECT * FROM dmarc_alerts WHERE domain = $1 AND resolved_at IS NULL AND severity = 'warn' AND notified_at IS NULL AND acked_at IS NULL ORDER BY opened_at, id`,
        [domain],
      )
      const [last] = await db.all('SELECT MAX(notified_at) AS at FROM dmarc_alerts WHERE domain = $1', [domain])
      return { alerts: rows.map(alertOf), lastNoticeAt: last?.at === null || last === undefined ? null : num(last.at) }
    },

    async markNoticed(ids, at) {
      for (const id of ids) await db.run('UPDATE dmarc_alerts SET notified_at = $1 WHERE id = $2', [at, id])
    },
  }
}
