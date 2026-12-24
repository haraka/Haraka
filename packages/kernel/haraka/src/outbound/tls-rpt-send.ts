import { randomBytes } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { gzipSync } from 'node:zlib'
import type { Cancellable, DnsResolver, TraceId } from '#core'
import { publicFetch } from '#core/public-net'
import type { QueueStore } from '#queue'
import { date_to_str } from '@haraka/utils'
import { domainOf, envelopeAddress } from './address.ts'
import type { GeneratedMessage, PrepareGenerated } from './dsn-queue.ts'
import type { TlsReportCollector, TlsRptReport } from './tls-rpt.ts'

/** Caps per-domain TLS-RPT reporting fan-out so a hostile `_smtp._tls` TXT record cannot amplify outbound traffic. */
export const MAX_RUA_URIS = 8
export const MAX_MAILTO_RECIPIENTS = 8
/** Domains whose record is looked up and whose report is sent at once: a day may have seen many thousands. */
const SEND_CONCURRENCY = 16

/** RFC 8460 §3: the `rua` URIs of the one `v=TLSRPTv1` TXT record, or null. */
export function parseTlsRptRecord(records: readonly string[]): string[] | null {
  const rpt = records.filter((r) => /^v=TLSRPTv1\s*(;|$)/.test(r))
  if (rpt.length !== 1) return null
  for (const field of (rpt[0] as string).split(';')) {
    const eq = field.indexOf('=')
    if (field.slice(0, eq).trim() === 'rua') {
      const uris = field
        .slice(eq + 1)
        .split(',')
        .map((u) => u.trim())
        .filter((u) => /^(mailto|https):/i.test(u))
        .slice(0, MAX_RUA_URIS)
      return uris.length ? uris : null
    }
  }
  return null
}

export interface TlsRptSenderOptions {
  readonly dns: DnsResolver
  readonly store: QueueStore
  /** RFC 8460 §4.4 organization-name and contact-info. */
  readonly org: { readonly name: string; readonly contact: string }
  /** The report mail's From address. */
  readonly from: string
  /** This host: TLS-Report-Submitter and Message-ID domain. */
  readonly me: string
  readonly fetch?: typeof fetch
  /** Runs `pre_send_trans_email` and DKIM-signs a report mail (RFC 8460 §5.3 asks for the signature). */
  readonly prepare?: PrepareGenerated
}

export interface SendResult {
  readonly domain: string
  readonly uri: string
  readonly ok: boolean
  readonly detail: string
}

const b64lines = (b: Buffer) => b.toString('base64').replace(/(.{76})(?=.)/g, '$1\r\n')

/** RFC 8460 §5.3 mail: a multipart/report of type `tlsrpt` with the gzipped JSON attached. */
export function reportMessage(
  report: TlsRptReport,
  domain: string,
  gz: Buffer,
  o: { readonly from: string; readonly to: string; readonly me: string; readonly now: number },
): Buffer {
  const clean = (s: string) => s.replace(/\p{Cc}+/gu, '').replace(/["\\]/g, '')
  // the mail is composed before the next hop's 8BITMIME is known, and outbound does not downgrade
  const host = (s: string) => domainToASCII(clean(s)) || clean(s).replace(/[^\p{ASCII}]/gu, '?')
  const mailbox = (s: string) => {
    const at = s.lastIndexOf('@')
    return at < 0 ? clean(s) : `${clean(s.slice(0, at))}@${host(s.slice(at + 1))}`
  }
  const safeDomain = host(domain)
  const safeReportId = clean(report['report-id']).replace(/[^\p{ASCII}]/gu, '?')
  const me = host(o.me)
  const start = Math.floor(Date.parse(report['date-range']['start-datetime']) / 1000)
  const end = Math.floor(Date.parse(report['date-range']['end-datetime']) / 1000)
  const boundary = `tlsrpt-${randomBytes(12).toString('hex')}`
  const filename = `${me}!${safeDomain}!${start}!${end}.json.gz`
  return Buffer.from(
    [
      `From: <${mailbox(o.from)}>`,
      `To: <${mailbox(o.to)}>`,
      `Date: ${date_to_str(new Date(o.now))}`,
      `Message-ID: <${randomBytes(16).toString('hex')}@${me}>`,
      `Subject: Report Domain: ${safeDomain} Submitter: ${me} Report-ID: <${safeReportId}>`,
      `TLS-Report-Domain: ${safeDomain}`,
      `TLS-Report-Submitter: ${me}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/report; report-type="tlsrpt"; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      `This is an aggregate TLS report (RFC 8460) from ${me} for ${safeDomain}.`,
      '',
      `--${boundary}`,
      'Content-Type: application/tlsrpt+gzip',
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${filename}"`,
      '',
      b64lines(gz),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  )
}

/**
 * Sends the collected TLS-RPT reports (RFC 8460 §5): one per policy domain that publishes `_smtp._tls`, gzipped JSON
 * POSTed to each `https:` URI or mailed to each `mailto:` address through the queue (class `report`). Domains without
 * a record are skipped. The collector starts a new period first, so results recorded while the reports go out count
 * towards the next one.
 */
export async function sendTlsReports(
  collector: TlsReportCollector,
  o: TlsRptSenderOptions,
  now = Date.now(),
  signal?: Cancellable,
): Promise<SendResult[]> {
  const period = collector.cut(now)
  const domains = period.domains()
  const byDomain: SendResult[][] = []
  let next = 0
  const worker = async () => {
    for (let i = next++; i < domains.length; i = next++)
      byDomain[i] = await sendDomain(period, domains[i] as string, o, now, signal)
  }
  await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, domains.length) }, worker))
  return byDomain.flat()
}

/** The report of one policy domain to each URI its `_smtp._tls` record names. */
async function sendDomain(
  period: TlsReportCollector,
  domain: string,
  o: TlsRptSenderOptions,
  now: number,
  signal?: Cancellable,
): Promise<SendResult[]> {
  const results: SendResult[] = []
  // the URI comes from the remote domain's DNS: public addresses only, redirects not followed
  const doFetch = o.fetch ?? publicFetch
  let uris: string[] | null = null
  try {
    uris = parseTlsRptRecord((await o.dns.resolve(`_smtp._tls.${domain}`, 'TXT', signal)).records)
  } catch (err) {
    results.push({ domain, uri: '', ok: false, detail: `TLSRPT lookup failed: ${(err as Error).message}` })
    return results
  }
  if (!uris) return results
  const report = period.report(domain, o.org, now)
  const gz = gzipSync(JSON.stringify(report))
  for (const uri of uris) {
    try {
      if (/^https:/i.test(uri)) {
        const res = await doFetch(uri, {
          method: 'POST',
          headers: { 'Content-Type': 'application/tlsrpt+gzip' },
          body: gz,
          ...(signal && { signal: signal as AbortSignal }),
        })
        await res.body?.cancel()
        results.push({ domain, uri, ok: res.ok, detail: `HTTP ${res.status}` })
        continue
      }
      const recipients = decodeURIComponent(uri.slice('mailto:'.length).split('?')[0] as string)
        .split(',')
        .slice(0, MAX_MAILTO_RECIPIENTS)
      for (const to of recipients) {
        // parsed first: an address the RFC 5321 parser takes holds no line break for the To field below
        const rcpt = envelopeAddress(to)
        const mail: GeneratedMessage = {
          mailFrom: envelopeAddress(o.from),
          rcpts: [rcpt],
          notes: {},
          message: reportMessage(report, domain, gz, { from: o.from, to, me: o.me, now }),
        }
        const ready = o.prepare ? await o.prepare(mail) : mail
        const [item] = await o.store.enqueue(
          {
            traceId: `tlsrpt-${report['report-id']}` as TraceId,
            tenant: null,
            mailFrom: mail.mailFrom,
            mailParams: {},
            rcpts: [
              {
                address: rcpt,
                params: {},
                destination: { class: 'report', domain: domainOf(rcpt), transport: 'smtp', relay: null },
              },
            ],
            notes: ready.notes,
            origin: { session: null, txn: null, remoteIp: null, auth: null },
            dsn: {},
            // a copy: Blob takes only ArrayBuffer-backed views, and the message may sit on a shared buffer
            body: new Blob([new Uint8Array(ready.message)]).stream(),
          },
          signal,
        )
        results.push({ domain, uri: `mailto:${to}`, ok: true, detail: `queued as ${item?.id}` })
      }
    } catch (err) {
      results.push({ domain, uri, ok: false, detail: (err as Error).message })
    }
  }
  return results
}

/** Milliseconds until the next UTC midnight: reports cover one UTC day (RFC 8460 §4.1). */
export const untilUtcMidnight = (now: number): number => 86_400_000 - (now % 86_400_000)
