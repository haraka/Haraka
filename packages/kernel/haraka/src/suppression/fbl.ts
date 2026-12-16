import diagnostics_channel from 'node:diagnostics_channel'
import {
  definePluginFor,
  HarakaError,
  type ListBounces,
  type MessageBody,
  metricsServiceRef,
  type SessionId,
  type SuppressionList,
  suppressionListRef,
  type TenantId,
  type TransactionCtx,
  type TransactionId,
  listBouncesRef,
} from '#core'
import { verifyDkim } from '../mailauth/verify.ts'
import type { SmtpHooks } from '../smtp/hooks.ts'
import { addrSpec, type ArfReport, parseArf } from './arf.ts'
import { type SuppressionConfig, suppressionSchema } from './service.ts'

/** `node:diagnostics_channel` message of a feedback report taken by the `fbl` plugin (`haraka/bulk-events` exports it). */
export interface FblChannels {
  'haraka:fbl:report': {
    /** `recipients` are the ones taken: those named by this server's tokens, or by a listed reporter. */
    readonly report: ArfReport
    /** The tenant whose list the complaint went to: the token's, else the report transaction's. */
    readonly tenant: TenantId | null
    /** The session and transaction that delivered the report. */
    readonly session: SessionId
    readonly txn: TransactionId
  }
}

const reported = diagnostics_channel.channel('haraka:fbl:report')

/**
 * What one report is read for: the fields and the reported message's header are at its start, and a reported message
 * may carry attachments of any size.
 */
export const MAX_REPORT_BYTES = 1 << 20

/** Complaints one report adds; the rest are logged. */
export const MAX_REPORT_RECIPIENTS = 5

/** Metric labels: a reporter's own feedback type is counted as `other`. */
const KNOWN_TYPES = new Set(['abuse', 'fraud', 'virus', 'other', 'not-spam', 'auth-failure'])

async function head(body: MessageBody): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of body.stream()) {
    chunks.push(chunk)
    size += chunk.length
    if (size >= MAX_REPORT_BYTES) break
  }
  return Buffer.concat(chunks).subarray(0, MAX_REPORT_BYTES).toString('utf8')
}

const isFblAddress = (config: SuppressionConfig, address: string) =>
  config.fbl.addresses.some((a) => a.toLowerCase() === address.toLowerCase())

type Authority =
  | { readonly tenant: TenantId | null; readonly recipients: readonly string[] }
  | { readonly ignored: 'unproven' | 'dkim'; readonly why: string }

/** The list's tenant and member a mailing list's VERP bounce address in the report names. */
async function listBounce(ctx: TransactionCtx<SuppressionConfig>, report: ArfReport, lists: ListBounces | undefined) {
  if (lists === undefined) return null
  for (const address of new Set([report.returnPath, report.originalMailFrom])) {
    if (!address) continue
    const target = await lists.bounceTarget(address, ctx.signal)
    if (target !== null) return target
  }
  return null
}

/**
 * Whose complaint a report may add. Anyone can mail a report, so its own fields are taken only from a listed reporter
 * whose DKIM signature aligns with its From. Otherwise the reported message must carry this server's one-click
 * unsubscribe tokens, which name the tenant and recipient: a POST to those URLs already suppresses them. A mailing
 * list's VERP return path is such a token too: it names the list and the member.
 */
async function authority(
  ctx: TransactionCtx<SuppressionConfig>,
  report: ArfReport,
  list: SuppressionList | undefined,
): Promise<Authority> {
  const proven =
    list === undefined ? [] : report.unsubscribe.map((u) => list.unsubscribeTarget(u)).filter((t) => t !== null)
  const [first] = proven
  if (first !== undefined)
    return {
      tenant: first.tenant,
      recipients: [...new Set(proven.filter((t) => t.tenant === first.tenant).map((t) => t.address))],
    }
  const bounce = await listBounce(ctx, report, ctx.services.find(listBouncesRef))
  if (bounce !== null) return { tenant: bounce.tenant, recipients: [bounce.address] }
  const reporters = ctx.config.fbl.reporters.map((r) => r.toLowerCase())
  const listed = (domain: string) => reporters.some((r) => domain === r || domain.endsWith(`.${r}`))
  const froms = ctx.headers.get('from')
  const from = (froms.length === 1 ? addrSpec(froms[0] as string) : null) ?? ''
  const domain = from.slice(from.lastIndexOf('@') + 1).toLowerCase()
  // checked before DKIM: a stranger's report costs no DNS lookups of domains it names
  if (!listed(domain))
    return {
      ignored: 'unproven',
      why: `no unsubscribe token or list bounce address of this server in the reported message, and ${domain || 'the sender'} is no listed reporter`,
    }
  const dkim = await verifyDkim(ctx.txn, ctx.txn.body as MessageBody, {
    dns: ctx.dns,
    signal: ctx.signal,
    strict: false,
    minBitLength: 1024,
  })
  const aligned = (s: (typeof dkim.results)[number]) =>
    s.status.result === 'pass' && typeof s.status.aligned === 'string' && listed(s.status.aligned.toLowerCase())
  if (!dkim.results.some(aligned))
    return { ignored: 'dkim', why: `${domain} is a listed reporter, but the report has no DKIM pass aligned with it` }
  return { tenant: ctx.txn.tenant, recipients: report.recipients }
}

/**
 * Feedback-loop reports (RFC 5965 ARF) to suppression.ini `[fbl] addresses`: the plugin's `queue` hook takes a message
 * with such a recipient in the session, with every other recipient, as any queue hook takes a message. For a report
 * with `authority`, it adds a `complaint` entry for each complaining recipient (feedback types in `[fbl] types`) that
 * is an address, and publishes `haraka:fbl:report`; any other report is logged, counted and dropped. The report is
 * accepted whatever it holds: a refusal would only make the reporter retry or stop sending reports.
 */
export const fblPlugin = definePluginFor<SmtpHooks<MessageBody>>()<SuppressionConfig>({
  name: 'fbl',
  config: { file: 'suppression.ini', schema: suppressionSchema },
  hooks: {
    rcpt: (ctx, rcpt) => (isFblAddress(ctx.config, rcpt.address.address) ? { action: 'accept' } : undefined),
    async queue(ctx) {
      const txn = ctx.txn
      if (!txn.rcpts.some((r) => isFblAddress(ctx.config, r.address.address))) return
      const counted = ctx.services
        .get(metricsServiceRef)
        .counter('fbl_reports_total', 'Feedback-loop reports received', ['type'])
      const report = parseArf(await head(txn.body as MessageBody), ctx.session.local.host)
      if (report === null) {
        counted.inc({ type: 'invalid' })
        ctx.log.warn('feedback-loop message holds no ARF report: dropped')
        return { id: txn.id, text: 'Feedback report received' }
      }
      counted.inc({ type: KNOWN_TYPES.has(report.feedbackType) ? report.feedbackType : 'other' })
      const list = ctx.services.find(suppressionListRef)
      const granted = await authority(ctx, report, list)
      if ('ignored' in granted) {
        ctx.services
          .get(metricsServiceRef)
          .counter('fbl_reports_ignored_total', 'Feedback-loop reports ignored as unauthenticated', ['reason'])
          .inc({ reason: granted.ignored })
        ctx.log.info(`feedback report ignored: ${granted.why}`)
        return { id: txn.id, text: 'Feedback report received' }
      }
      const recipients = granted.recipients.slice(0, MAX_REPORT_RECIPIENTS)
      if (ctx.config.fbl.types.includes(report.feedbackType)) {
        if (list === undefined)
          ctx.log.warn('feedback-loop report not added: the suppression service is not in config/services')
        else
          for (const address of recipients) {
            try {
              await list.add(
                { tenant: granted.tenant, target: address, reason: 'complaint', source: 'fbl' },
                ctx.signal,
              )
            } catch (err) {
              if (!(err instanceof HarakaError && err.code === 'SUPPRESSION_INVALID')) throw err
              ctx.log.warn(`complaint for ${address} not added: ${err.message}`)
            }
          }
      }
      const over = granted.recipients.length - recipients.length
      ctx.log.info(
        `feedback report ${report.feedbackType} from ${report.userAgent ?? 'unknown agent'}: ` +
          `${recipients.join(', ') || 'recipient redacted'}${over > 0 ? `; ${over} more not taken` : ''}` +
          `${report.txn ? ` (sent in ${report.txn})` : ''}`,
      )
      if (reported.hasSubscribers)
        reported.publish({
          report: { ...report, recipients },
          tenant: granted.tenant,
          session: txn.session,
          txn: txn.id,
        } satisfies FblChannels['haraka:fbl:report'])
      return { id: txn.id, text: 'Feedback report received' }
    },
  },
})
