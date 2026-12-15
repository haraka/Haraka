import diagnostics_channel from 'node:diagnostics_channel'
import {
  definePluginFor,
  HarakaError,
  type MessageBody,
  metricsServiceRef,
  type SessionId,
  suppressionListRef,
  type TenantId,
  type TransactionId,
} from '#core'
import type { SmtpHooks } from '../smtp/hooks.ts'
import { type ArfReport, parseArf } from './arf.ts'
import { type SuppressionConfig, suppressionSchema } from './service.ts'

/** `node:diagnostics_channel` message of a feedback report taken by the `fbl` plugin (`haraka/bulk-events` exports it). */
export interface FblChannels {
  'haraka:fbl:report': {
    readonly report: ArfReport
    /** The tenant whose list the complaint went to: the report transaction's. */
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

/**
 * Feedback-loop reports (RFC 5965 ARF) to suppression.ini `[fbl] addresses`: the plugin's `queue` hook takes a message
 * with such a recipient in the session, with every other recipient, as any queue hook takes a message. It adds a
 * `complaint` entry for each complaining recipient (feedback types in `[fbl] types`) that is an address, and publishes
 * `haraka:fbl:report`. The report is accepted whatever it holds: a refusal would only make the reporter retry or stop
 * sending reports.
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
      if (ctx.config.fbl.types.includes(report.feedbackType)) {
        if (list === undefined)
          ctx.log.warn('feedback-loop report not added: the suppression service is not in config/services')
        else
          for (const address of report.recipients) {
            try {
              await list.add({ tenant: txn.tenant, target: address, reason: 'complaint', source: 'fbl' }, ctx.signal)
            } catch (err) {
              if (!(err instanceof HarakaError && err.code === 'SUPPRESSION_INVALID')) throw err
              ctx.log.warn(`complaint for ${address} not added: ${err.message}`)
            }
          }
      }
      ctx.log.info(
        `feedback report ${report.feedbackType} from ${report.userAgent ?? 'unknown agent'}: ` +
          `${report.recipients.join(', ') || 'recipient redacted'}${report.txn ? ` (sent in ${report.txn})` : ''}`,
      )
      if (reported.hasSubscribers)
        reported.publish({
          report,
          tenant: txn.tenant,
          session: txn.session,
          txn: txn.id,
        } satisfies FblChannels['haraka:fbl:report'])
      return { id: txn.id, text: 'Feedback report received' }
    },
  },
})
