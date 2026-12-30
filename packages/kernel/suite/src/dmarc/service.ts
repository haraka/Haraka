import { type ConfigLoader, schema } from '@haraka/config/schema'
import { clockServiceRef, createServiceRef, dnsServiceRef, type Logger, type Services } from 'haraka/core'
import type { DirectoryBackend } from 'haraka/sasl'
import type { SqlDb } from '../auth/directory/sql-db.ts'
import { trustedAuthservRef } from '../auth-results.ts'
import type { ReportIntake } from '../deliver/index.ts'
import { createIntake, type DmarcReportsConfig } from './intake.ts'
import { createRuaLookup } from './rua.ts'
import { createDmarcStore, DAY_MS, type DmarcStore } from './store.ts'

export const dmarcReportsShape = {
  main: {
    /** Read and keep the aggregate DMARC reports sent to the `rua` addresses of the domains that have them switched on. */
    enabled: 'bool=false',
    /** Reports are kept this many days after the period they cover; the daily housekeeping job removes older ones. */
    keep_days: { type: 'int', default: 400, min: 1 },
    /** The folder of the receiving account that report mail is filed in, marked read; created on first use. */
    folder: 'string=DMARC reports',
    /** Mail larger than this is not read as a report and is delivered as usual. */
    max_report_bytes: 'bytes=10MB',
  },
} as const

export interface DmarcService {
  readonly store: DmarcStore
  readonly intake: ReportIntake
  /** `dmarc_reports.ini [main] enabled`, read live. */
  enabled(): boolean
  /** Removes the reports and failures older than `keep_days`; the housekeeping job calls it. */
  purge(): Promise<{ reports: number; failures: number }>
}

export const dmarcServiceRef = createServiceRef<DmarcService>('dmarc.reports')

export interface DmarcContext {
  readonly config: ConfigLoader
  readonly log: Logger
  readonly services: Services
}

/** The DMARC report store in the directory's database, and the intake that fills it. */
export async function createDmarcService(
  ctx: DmarcContext,
  db: SqlDb,
  directory: DirectoryBackend,
  now?: () => number,
): Promise<DmarcService> {
  const live = await ctx.config.load('dmarc_reports.ini', schema(dmarcReportsShape))
  const config = (): DmarcReportsConfig => live.current().value.main
  const clock = now ?? (() => ctx.services.find(clockServiceRef)?.now() ?? Date.now())
  const store = createDmarcStore(db, clock)
  const log = ctx.log.child({ origin: 'dmarc' })
  return {
    store,
    enabled: () => config().enabled,
    intake: createIntake({
      store,
      rua: createRuaLookup(() => ctx.services.get(dnsServiceRef), clock),
      directory,
      log,
      config,
      trusted: () => ctx.services.find(trustedAuthservRef)?.trusted() ?? [],
      now: clock,
    }),
    async purge() {
      const removed = await store.purge(clock() - config().keep_days * DAY_MS)
      if (removed.reports + removed.failures > 0)
        log.info(`removed ${removed.reports} DMARC reports and ${removed.failures} failures past keep_days`)
      return removed
    },
  }
}
