import { type ConfigLoader, schema } from '@haraka/config/schema'
import { clockServiceRef, createServiceRef, dnsServiceRef, type Logger, type Services } from 'haraka/core'
import { languageForPerson, loadCatalogs } from 'haraka/i18n'
import { dkimKeyStoreRef } from 'haraka/outbound'
import type { DirectoryBackend } from 'haraka/sasl'
import type { SqlDb } from '../auth/directory/sql-db.ts'
import { trustedAuthservRef } from '../auth-results.ts'
import type { ReportIntake } from '../deliver/index.ts'
import { i18nConfigShape } from '../i18n-server.ts'
import { queueSystemMail, systemMessageId } from '../system-mail.ts'
import { webmailConfigShape } from '../webmail/config.ts'
import { type AlertEngine, createAlertEngine } from './alerts.ts'
import { createIntake, type DmarcReportsConfig } from './intake.ts'
import { dmarcNotice } from './notice.ts'
import { dmarcNotice as texts } from './notice.i18n.ts'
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
  alerts: {
    /** Failing source: messages from one IP address in 7 days that failed alignment, from an address that never passed. */
    fail_source_messages: { type: 'int', default: 20, min: 1 },
    /** Failing share: percent of the messages of 7 days that failed alignment. */
    fail_share_percent: { type: 'int', default: 25, min: 1, max: 100 },
    /** Failing share needs at least this many messages in 7 days. */
    fail_share_min_messages: { type: 'int', default: 50, min: 1 },
    /** Enforcement: messages receivers quarantined or rejected in 7 days because of the policy. */
    enforce_messages: { type: 'int', default: 10, min: 1 },
    /** Reports stopped: no report for this many days after reports arrived on 5 of the 14 days before. */
    stopped_days: { type: 'int', default: 3, min: 1, max: 30 },
    /** Addresses that get one plain-text mail per domain per day while a warning alert is open; empty: no mail. */
    notify: 'list=',
  },
} as const

export interface DmarcService {
  readonly store: DmarcStore
  readonly intake: ReportIntake
  /** `dmarc_reports.ini [main] enabled`, read live. */
  enabled(): boolean
  /** The alerts about the reports: evaluated after a report is stored and by the housekeeping job. */
  readonly alerts: AlertEngine
  /** Removes the reports and failures older than `keep_days`; the housekeeping job calls it. */
  purge(): Promise<{ reports: number; failures: number; alerts: number }>
}

export const dmarcServiceRef = createServiceRef<DmarcService>('dmarc.reports')

export interface DmarcContext {
  readonly config: ConfigLoader
  readonly log: Logger
  readonly services: Services
  /** The server's name (`ServiceContext.me`); without it no alert is mailed. */
  readonly me?: string
}

/** The admin UI's page of `domain`; `webmail.ini [main] admin_url` is the UI, on this server when it has no host. */
const adminPage = (adminUrl: string, me: string, domain: string): string | null =>
  adminUrl === ''
    ? null
    : `${/^https?:/.test(adminUrl) ? adminUrl : `https://${me}${adminUrl}`}#/domains/${domain}/dmarc`

/** The DMARC report store in the directory's database, and the intake that fills it. */
export async function createDmarcService(
  ctx: DmarcContext,
  db: SqlDb,
  directory: DirectoryBackend,
  now?: () => number,
): Promise<DmarcService> {
  const live = await ctx.config.load('dmarc_reports.ini', schema(dmarcReportsShape))
  const config = (): DmarcReportsConfig => live.current().value.main
  const webmail = await ctx.config.load('webmail.ini', schema(webmailConfigShape))
  const i18n = await ctx.config.load('i18n.ini', schema(i18nConfigShape))
  const clock = now ?? (() => ctx.services.find(clockServiceRef)?.now() ?? Date.now())
  const store = createDmarcStore(db, clock)
  const log = ctx.log.child({ origin: 'dmarc' })
  const { me } = ctx
  const alerts = createAlertEngine({
    store,
    queries: store,
    directory,
    log,
    config: () => live.current().value.alerts,
    now: clock,
    ...(me && {
      async notice(domain, open, to) {
        const locale = languageForPerson({
          domainDefault: (await directory.domain(domain))?.language ?? null,
          serverDefault: i18n.current().value.main.language,
        })
        await loadCatalogs(locale, [texts.name])
        const at = clock()
        const message = dmarcNotice({
          me,
          to,
          domain,
          alerts: open,
          link: adminPage(webmail.current().value.main.admin_url, me, domain),
          date: new Date(at),
          messageId: systemMessageId('dmarc', me, at),
          locale,
        })
        const keys = ctx.services.find(dkimKeyStoreRef)
        await queueSystemMail({ me, services: ctx.services, ...(keys ? { keys } : {}) }, to, message)
        log.info(`DMARC alert notice for ${domain} queued`)
      },
    }),
  })
  return {
    store,
    enabled: () => config().enabled,
    alerts,
    intake: createIntake({
      store,
      rua: createRuaLookup(() => ctx.services.get(dnsServiceRef), clock),
      directory,
      log,
      config,
      trusted: () => ctx.services.find(trustedAuthservRef)?.trusted() ?? [],
      now: clock,
      stored: (domain) => alerts.afterReport(domain),
    }),
    async purge() {
      const removed = await store.purge(clock() - config().keep_days * DAY_MS)
      if (removed.reports + removed.failures > 0)
        log.info(`removed ${removed.reports} DMARC reports and ${removed.failures} failures past keep_days`)
      return removed
    },
  }
}
