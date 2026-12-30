import { randomBytes } from 'node:crypto'
import type { SqlValue } from '../auth/directory/sql-db.ts'

export const num = (v: unknown): number => Number(v ?? 0)
/** A time-ordered id: reports, failures and alerts sort by when they arrived. */
export const newId = (at: number) => `${String(at).padStart(13, '0')}-${randomBytes(4).toString('hex')}`

/** `domain` and its subdomains: reports name the policy domain they were sent for. */
export const inDomain = (column: string, domain: string, params: SqlValue[]): string => {
  params.push(domain, `%.${domain.replace(/[\\%_]/g, '\\$&')}`)
  return `(${column} = $${params.length - 1} OR ${column} LIKE $${params.length} ESCAPE '\\')`
}

export const ALIGNED = '(x.dkim_aligned = 1 OR x.spf_aligned = 1)'
export const FAILING =
  '(COALESCE(x.dkim_aligned, 0) + COALESCE(x.spf_aligned, 0) = 0 AND (x.dkim_aligned = 0 OR x.spf_aligned = 0))'
export const sum = (when: string) => `SUM(CASE WHEN ${when} THEN x.count ELSE 0 END)`
