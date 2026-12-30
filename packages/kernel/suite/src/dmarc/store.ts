import { randomBytes } from 'node:crypto'
import type { SqlDb, SqlRow, SqlValue } from '../auth/directory/sql-db.ts'
import type { DmarcRecord, DmarcReport } from './report-xml.ts'

export const DAY_MS = 86_400_000
/** `dmarc_failures` keeps this many rows, the newest. */
export const MAX_FAILURES = 1000
const CHUNK = 100

export interface ReceivedReport {
  readonly authenticated: boolean
  readonly receivedAt: number
  /** The Message-ID of the mail filed in the account. */
  readonly filedMessageId: string | null
}

export interface SourceSummary {
  readonly ip: string
  readonly messages: number
  readonly dkimAligned: number
  readonly spfAligned: number
  /** Messages with either alignment. */
  readonly aligned: number
  /** Messages with no alignment that pass and one that fails. */
  readonly failing: number
  readonly headerFrom: readonly string[]
  readonly reporters: readonly string[]
  readonly firstSeen: number
  readonly lastSeen: number
}

export interface DaySummary {
  /** UTC date of the report's end. */
  readonly day: string
  readonly messages: number
  readonly aligned: number
  readonly failing: number
}

export interface Summary {
  readonly domain: string
  readonly days: number
  readonly since: number
  readonly reports: number
  readonly messages: number
  readonly aligned: number
  readonly failing: number
  /** Messages whose results the reporter did not give. */
  readonly unknown: number
  /** aligned / (aligned + failing) in percent, one decimal; null when no message has a known result. */
  readonly alignedPercent: number | null
  readonly dkimAligned: number
  readonly spfAligned: number
  readonly dispositions: {
    readonly none: number
    readonly quarantine: number
    readonly reject: number
    readonly unknown: number
  }
  readonly byDay: readonly DaySummary[]
  readonly reporters: readonly { readonly org: string; readonly reports: number; readonly messages: number }[]
}

export interface ReportListing {
  readonly id: string
  readonly domain: string
  readonly org: string
  readonly reportId: string
  readonly begin: number
  readonly end: number
  readonly p: string
  readonly receivedAt: number
  readonly authenticated: boolean
  readonly messages: number
}

export interface StoredReport extends ReportListing {
  readonly email: string | null
  readonly adkim: string | null
  readonly aspf: string | null
  readonly sp: string | null
  readonly pct: number | null
  readonly filedMessageId: string | null
  readonly records: readonly (DmarcRecord & { readonly seq: number })[]
}

export interface Failure {
  readonly id: string
  readonly domain: string
  readonly org: string | null
  readonly receivedAt: number
  readonly reason: string
}

/** What the query API and the CLI read. */
export interface DmarcQueries {
  summary(domain: string, days: number): Promise<Summary>
  sources(domain: string, days: number, limit: number): Promise<readonly SourceSummary[]>
  reports(
    domain: string,
    limit: number,
    before?: string,
  ): Promise<{ items: readonly ReportListing[]; next: string | null }>
  report(domain: string, id: string): Promise<StoredReport | null>
  failures(domain: string, limit: number): Promise<readonly Failure[]>
}

export interface DmarcStore extends DmarcQueries {
  /** Stores one report with its records in one transaction; 'duplicate' when (org, report id, domain) is stored. */
  add(report: DmarcReport, records: readonly DmarcRecord[], received: ReceivedReport): Promise<'stored' | 'duplicate'>
  addFailure(f: { domain: string; org: string | null; reason: string; receivedAt: number }): Promise<void>
  /** Removes the reports that ended before `before`, and the failures received before it. */
  purge(before: number): Promise<{ reports: number; failures: number }>
}

const num = (v: unknown): number => Number(v ?? 0)
const bool = (v: unknown): boolean | null => (v === null || v === undefined ? null : Number(v) === 1)
const bit = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0)
/** A time-ordered id: reports and failures sort by when they arrived. */
const newId = (at: number) => `${String(at).padStart(13, '0')}-${randomBytes(4).toString('hex')}`

/** `domain` and its subdomains: reports name the policy domain they were sent for. */
const inDomain = (column: string, domain: string, params: SqlValue[]): string => {
  params.push(domain, `%.${domain.replace(/[\\%_]/g, '\\$&')}`)
  return `(${column} = $${params.length - 1} OR ${column} LIKE $${params.length} ESCAPE '\\')`
}

const ALIGNED = '(x.dkim_aligned = 1 OR x.spf_aligned = 1)'
const FAILING =
  '(COALESCE(x.dkim_aligned, 0) + COALESCE(x.spf_aligned, 0) = 0 AND (x.dkim_aligned = 0 OR x.spf_aligned = 0))'
const sum = (when: string) => `SUM(CASE WHEN ${when} THEN x.count ELSE 0 END)`

const day = (index: number) => new Date(index * DAY_MS).toISOString().slice(0, 10)

export function createDmarcStore(db: SqlDb, now: () => number = Date.now): DmarcStore {
  async function insertRows(
    tx: SqlDb,
    table: string,
    columns: readonly string[],
    rows: readonly (readonly SqlValue[])[],
  ): Promise<void> {
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      const params = chunk.flat()
      const width = columns.length
      const values = chunk.map((_, r) => `(${columns.map((_, c) => `$${r * width + c + 1}`).join(', ')})`)
      await tx.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${values.join(', ')}`, params)
    }
  }

  return {
    async add(report, records, received) {
      const id = newId(received.receivedAt)
      return db.transaction(async (tx) => {
        const changed = await tx.run(
          `INSERT INTO dmarc_reports (id, domain, org, report_id, email, begin_at, end_at, adkim, aspf, p, sp, pct,
             received_at, authenticated, filed_message_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (org, report_id, domain) DO NOTHING`,
          [
            id,
            report.domain,
            report.org,
            report.reportId,
            report.email,
            report.begin,
            report.end,
            report.adkim,
            report.aspf,
            report.p,
            report.sp,
            report.pct,
            received.receivedAt,
            received.authenticated ? 1 : 0,
            received.filedMessageId,
          ],
        )
        if (changed === 0) return 'duplicate'
        await insertRows(
          tx,
          'dmarc_records',
          [
            'report',
            'seq',
            'source_ip',
            'count',
            'disposition',
            'dkim_aligned',
            'spf_aligned',
            'reason',
            'header_from',
            'envelope_from',
          ],
          records.map((r, seq) => [
            id,
            seq,
            r.sourceIp,
            r.count,
            r.disposition,
            bit(r.dkimAligned),
            bit(r.spfAligned),
            r.reason,
            r.headerFrom,
            r.envelopeFrom,
          ]),
        )
        await insertRows(
          tx,
          'dmarc_auth',
          ['report', 'seq', 'kind', 'domain', 'selector', 'result'],
          records.flatMap((r, seq) => r.auth.map((a) => [id, seq, a.kind, a.domain, a.selector, a.result])),
        )
        return 'stored'
      })
    },

    async addFailure(f) {
      await db.transaction(async (tx) => {
        await tx.run('INSERT INTO dmarc_failures (id, domain, org, received_at, reason) VALUES ($1, $2, $3, $4, $5)', [
          newId(f.receivedAt),
          f.domain,
          f.org,
          f.receivedAt,
          f.reason,
        ])
        await tx.run(
          `DELETE FROM dmarc_failures WHERE id NOT IN (SELECT id FROM dmarc_failures ORDER BY id DESC LIMIT ${MAX_FAILURES})`,
        )
      })
    },

    async purge(before) {
      return db.transaction(async (tx) => ({
        reports: await tx.run('DELETE FROM dmarc_reports WHERE end_at < $1', [before]),
        failures: await tx.run('DELETE FROM dmarc_failures WHERE received_at < $1', [before]),
      }))
    },

    async summary(domain, days) {
      const since = now() - days * DAY_MS
      const scope = (params: SqlValue[]) =>
        `${inDomain('r.domain', domain, params)} AND r.end_at >= $${params.push(since)}`
      const fromRecords = 'FROM dmarc_records x JOIN dmarc_reports r ON r.id = x.report'
      const p1: SqlValue[] = []
      const [total] = await db.all(
        `SELECT COALESCE(SUM(x.count), 0) AS messages, COALESCE(${sum(ALIGNED)}, 0) AS aligned,
           COALESCE(${sum(FAILING)}, 0) AS failing, COALESCE(${sum('x.dkim_aligned = 1')}, 0) AS dkim,
           COALESCE(${sum('x.spf_aligned = 1')}, 0) AS spf
         ${fromRecords} WHERE ${scope(p1)}`,
        p1,
      )
      const p2: SqlValue[] = []
      const [counted] = await db.all(`SELECT COUNT(*) AS reports FROM dmarc_reports r WHERE ${scope(p2)}`, p2)
      const p3: SqlValue[] = []
      const dispositions = await db.all(
        `SELECT x.disposition AS disposition, SUM(x.count) AS messages ${fromRecords} WHERE ${scope(p3)} GROUP BY x.disposition`,
        p3,
      )
      const p4: SqlValue[] = []
      const byDay = await db.all(
        `SELECT r.end_at / ${DAY_MS} AS day, SUM(x.count) AS messages, ${sum(ALIGNED)} AS aligned, ${sum(FAILING)} AS failing
         ${fromRecords} WHERE ${scope(p4)} GROUP BY r.end_at / ${DAY_MS} ORDER BY r.end_at / ${DAY_MS}`,
        p4,
      )
      const p5: SqlValue[] = []
      const reporters = await db.all(
        `SELECT r.org AS org, COUNT(DISTINCT r.id) AS reports, SUM(x.count) AS messages ${fromRecords} WHERE ${scope(p5)}
         GROUP BY r.org ORDER BY SUM(x.count) DESC, r.org`,
        p5,
      )
      const messages = num(total?.messages)
      const aligned = num(total?.aligned)
      const failing = num(total?.failing)
      const known = aligned + failing
      const by = (d: string | null) => num(dispositions.find((row) => (row.disposition ?? null) === d)?.messages)
      return {
        domain,
        days,
        since,
        reports: num(counted?.reports),
        messages,
        aligned,
        failing,
        unknown: messages - known,
        alignedPercent: known === 0 ? null : Math.round((aligned / known) * 1000) / 10,
        dkimAligned: num(total?.dkim),
        spfAligned: num(total?.spf),
        dispositions: { none: by('none'), quarantine: by('quarantine'), reject: by('reject'), unknown: by(null) },
        byDay: byDay.map((row) => ({
          day: day(num(row.day)),
          messages: num(row.messages),
          aligned: num(row.aligned),
          failing: num(row.failing),
        })),
        reporters: reporters.map((row) => ({
          org: String(row.org),
          reports: num(row.reports),
          messages: num(row.messages),
        })),
      }
    },

    async sources(domain, days, limit) {
      const from = 'FROM dmarc_records x JOIN dmarc_reports r ON r.id = x.report'
      const params: SqlValue[] = []
      const where = `${inDomain('r.domain', domain, params)} AND r.end_at >= $${params.push(now() - days * DAY_MS)}`
      const top = await db.all(
        `SELECT x.source_ip AS ip, SUM(x.count) AS messages, ${sum(ALIGNED)} AS aligned, ${sum(FAILING)} AS failing,
           ${sum('x.dkim_aligned = 1')} AS dkim, ${sum('x.spf_aligned = 1')} AS spf, MIN(r.begin_at) AS first_seen,
           MAX(r.end_at) AS last_seen
         ${from} WHERE ${where} GROUP BY x.source_ip ORDER BY SUM(x.count) DESC, x.source_ip LIMIT ${Math.trunc(limit)}`,
        params,
      )
      const names = async (column: string): Promise<Map<string, string[]>> => {
        const ps: SqlValue[] = []
        const rows = await db.all(
          `SELECT DISTINCT x.source_ip AS ip, ${column} AS name ${from} WHERE ${inDomain('r.domain', domain, ps)} AND r.end_at >= $${ps.push(now() - days * DAY_MS)} AND ${column} IS NOT NULL ORDER BY 1, 2`,
          ps,
        )
        const out = new Map<string, string[]>()
        for (const row of rows) out.set(String(row.ip), [...(out.get(String(row.ip)) ?? []), String(row.name)])
        return out
      }
      const [from_, orgs] = await Promise.all([names('x.header_from'), names('r.org')])
      return top.map((row) => ({
        ip: String(row.ip),
        messages: num(row.messages),
        dkimAligned: num(row.dkim),
        spfAligned: num(row.spf),
        aligned: num(row.aligned),
        failing: num(row.failing),
        headerFrom: from_.get(String(row.ip)) ?? [],
        reporters: orgs.get(String(row.ip)) ?? [],
        firstSeen: num(row.first_seen),
        lastSeen: num(row.last_seen),
      }))
    },

    async reports(domain, limit, before) {
      const params: SqlValue[] = []
      const scope = inDomain('r.domain', domain, params)
      const page = before === undefined ? '' : ` AND r.id < $${params.push(before)}`
      const rows = await db.all(
        `SELECT r.*, (SELECT COALESCE(SUM(count), 0) FROM dmarc_records WHERE report = r.id) AS messages
         FROM dmarc_reports r WHERE ${scope}${page} ORDER BY r.id DESC LIMIT ${Math.trunc(limit) + 1}`,
        params,
      )
      const items = rows.slice(0, limit).map(listing)
      return { items, next: rows.length > limit ? (items.at(-1)?.id ?? null) : null }
    },

    async report(domain, id) {
      const params: SqlValue[] = [id]
      const [row] = await db.all(
        `SELECT r.*, (SELECT COALESCE(SUM(count), 0) FROM dmarc_records WHERE report = r.id) AS messages
         FROM dmarc_reports r WHERE r.id = $1 AND ${inDomain('r.domain', domain, params)}`,
        params,
      )
      if (!row) return null
      const [records, auth] = await Promise.all([
        db.all('SELECT * FROM dmarc_records WHERE report = $1 ORDER BY seq', [id]),
        db.all('SELECT * FROM dmarc_auth WHERE report = $1 ORDER BY seq', [id]),
      ])
      return {
        ...listing(row),
        email: (row.email as string | null) ?? null,
        adkim: (row.adkim as string | null) ?? null,
        aspf: (row.aspf as string | null) ?? null,
        sp: (row.sp as string | null) ?? null,
        pct: row.pct === null ? null : num(row.pct),
        filedMessageId: (row.filed_message_id as string | null) ?? null,
        records: records.map((r) => ({
          seq: num(r.seq),
          sourceIp: String(r.source_ip),
          count: num(r.count),
          disposition: (r.disposition ?? null) as DmarcRecord['disposition'],
          dkimAligned: bool(r.dkim_aligned),
          spfAligned: bool(r.spf_aligned),
          reason: (r.reason as string | null) ?? null,
          headerFrom: (r.header_from as string | null) ?? null,
          envelopeFrom: (r.envelope_from as string | null) ?? null,
          auth: auth
            .filter((a) => num(a.seq) === num(r.seq))
            .map((a) => ({
              kind: a.kind as 'dkim' | 'spf',
              domain: String(a.domain),
              selector: (a.selector as string | null) ?? null,
              result: (a.result as string | null) ?? null,
            })),
        })),
      }
    },

    async failures(domain, limit) {
      const params: SqlValue[] = []
      const rows = await db.all(
        `SELECT * FROM dmarc_failures WHERE ${inDomain('domain', domain, params)} ORDER BY id DESC LIMIT ${Math.trunc(limit)}`,
        params,
      )
      return rows.map((r) => ({
        id: String(r.id),
        domain: String(r.domain),
        org: (r.org as string | null) ?? null,
        receivedAt: num(r.received_at),
        reason: String(r.reason),
      }))
    },
  }
}

function listing(row: SqlRow): ReportListing {
  return {
    id: String(row.id),
    domain: String(row.domain),
    org: String(row.org),
    reportId: String(row.report_id),
    begin: num(row.begin_at),
    end: num(row.end_at),
    p: String(row.p),
    receivedAt: num(row.received_at),
    authenticated: Number(row.authenticated) === 1,
    messages: num(row.messages),
  }
}
