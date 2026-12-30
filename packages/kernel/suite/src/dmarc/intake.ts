import type { Cancellable, Logger } from 'haraka/core'
import type { DirectoryBackend } from 'haraka/sasl'
import { authservId } from 'haraka/mailauth/authserv'
import type { ReportIntake } from '../deliver/index.ts'
import { resinfos } from '../dav/scheduling/auth-results.ts'
import { parseDmarcReportMail } from './parse.ts'
import type { RuaLookup } from './rua.ts'
import type { DmarcStore } from './store.ts'

export interface DmarcReportsConfig {
  readonly enabled: boolean
  readonly keep_days: number
  readonly folder: string
  readonly max_report_bytes: number
}

export interface IntakeOptions {
  readonly store: DmarcStore
  readonly rua: RuaLookup
  readonly directory: DirectoryBackend
  readonly log: Logger
  /** Read on every mail: dmarc_reports.ini may change. */
  readonly config: () => DmarcReportsConfig
  /** The authserv-ids whose Authentication-Results this server believes. */
  readonly trusted: () => readonly string[]
  readonly now?: () => number
  /** Called after a report or a failure was stored; a rejection is logged and does not change the delivery. */
  readonly stored?: (domain: string) => Promise<void>
}

const HEADER_LIMIT = 64 * 1024

/** The unfolded header block of a message, as text. */
function headerBlock(raw: Uint8Array): string {
  const head = Buffer.from(raw.subarray(0, HEADER_LIMIT)).toString('latin1')
  const end = head.search(/\r?\n\r?\n/)
  return (end < 0 ? head : head.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ')
}

const field = (block: string, name: string): string[] => {
  const prefix = `${name.toLowerCase()}:`
  return block
    .split(/\r?\n/)
    .filter((line) => line.slice(0, prefix.length).toLowerCase() === prefix)
    .map((line) => line.slice(prefix.length).trim())
}

/** A DKIM or DMARC pass in an Authentication-Results field one of `trusted` wrote (RFC 8601). */
export function authenticatedBy(raw: Uint8Array, trusted: readonly string[]): boolean {
  return field(headerBlock(raw), 'Authentication-Results').some(
    (value) =>
      trusted.includes(authservId(value)) &&
      resinfos(value).some((r) => r.result === 'pass' && (r.method === 'dkim' || r.method === 'dmarc')),
  )
}

const messageIdOf = (raw: Uint8Array): string | null => field(headerBlock(raw), 'Message-ID')[0]?.slice(0, 998) || null

const isWithin = (policyDomain: string, domain: string) =>
  policyDomain === domain || policyDomain.endsWith(`.${domain}`)

/** Orgs a foreign-domain report was logged for; one line each is enough. */
const MAX_LOGGED_ORGS = 1000

/**
 * Report intake at local delivery: a message to an address in the `rua` of a domain that has reports switched on is read
 * as a DMARC aggregate report, its data stored, and the caller files the message. A message that does not look like a
 * report, and any failure of this code, leave delivery as it was.
 */
export function createIntake(o: IntakeOptions): ReportIntake {
  const now = o.now ?? Date.now
  const loggedOrgs = new Set<string>()

  /** The domain whose reports `address` receives, or null. */
  async function reportDomain(address: string, signal?: Cancellable): Promise<string | null> {
    const at = address.lastIndexOf('@')
    if (at < 1) return null
    const domain = address.slice(at + 1).toLowerCase()
    const info = await o.directory.domain(domain, signal)
    if (info?.kind !== 'local' || info.dmarcReports !== true) return null
    return (await o.rua.lookup(domain, signal)).includes(address.toLowerCase()) ? domain : null
  }

  async function evaluate(domain: string): Promise<void> {
    await o
      .stored?.(domain)
      .catch((err: unknown) => o.log.warn(`DMARC alerts for ${domain} not evaluated`, err as Error))
  }

  async function handle(domain: string, raw: Uint8Array): Promise<boolean> {
    const parsed = await parseDmarcReportMail(raw)
    if (!parsed.ok && parsed.reason === 'not-a-report') return false
    const receivedAt = now()
    if (!parsed.ok) {
      o.log.warn(`DMARC report for ${domain} not read: ${parsed.reason}: ${parsed.detail}`)
      await o.store.addFailure({ domain, org: null, reason: `${parsed.reason}: ${parsed.detail}`, receivedAt })
      await evaluate(domain)
      return true
    }
    const { report, records } = parsed
    if (!isWithin(report.domain, domain)) {
      if (loggedOrgs.size < MAX_LOGGED_ORGS && !loggedOrgs.has(report.org)) {
        loggedOrgs.add(report.org)
        o.log.warn(`DMARC report from ${report.org} for ${report.domain}, sent to ${domain}: data discarded`)
      }
      return true
    }
    const result = await o.store.add(report, records, {
      authenticated: authenticatedBy(raw, o.trusted()),
      receivedAt,
      filedMessageId: messageIdOf(raw),
    })
    o.log.info(`DMARC report ${report.reportId} from ${report.org} for ${report.domain}: ${result}`)
    if (result === 'stored') await evaluate(domain)
    return true
  }

  return {
    async wants({ addresses, size }, signal) {
      const cfg = o.config()
      if (!cfg.enabled || size > cfg.max_report_bytes) return null
      try {
        for (const address of new Set(addresses)) {
          const domain = await reportDomain(address, signal)
          if (domain) return { domain, mailbox: cfg.folder }
        }
      } catch (err) {
        signal?.throwIfAborted()
        o.log.warn('DMARC report address check failed, delivering the message as it is', err as Error)
      }
      return null
    },

    async receive({ domain }, read, signal) {
      try {
        return await handle(domain, await read())
      } catch (err) {
        signal?.throwIfAborted()
        o.log.warn('DMARC report intake failed, delivering the message as it is', err as Error)
        return false
      }
    },
  }
}
