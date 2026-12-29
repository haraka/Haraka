import { isAscii } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import type { EnhancedStatus, Reply } from '#core'
import { date_to_str } from '@haraka/utils'
import { encode, wrap } from 'libqp'
import { addressWithALabel, displayAddress } from '#idna'
import { asciiText } from '@haraka/smtp'
import { isUtf8 } from './address.ts'

export type DsnAction = 'failed' | 'delayed' | 'delivered' | 'relayed'

export interface DsnRecipient {
  readonly address: string
  /** RFC 3461 ORCPT as given by the client. */
  readonly orcpt?: { readonly type: string; readonly address: string }
  readonly action: DsnAction
  readonly status: EnhancedStatus
  readonly remoteMta?: string
  /** The remote server's reply; absent when the failure was local (DNS, connection, policy). */
  readonly diagnostic?: Reply
  readonly lastAttemptAt?: number
  readonly willRetryUntil?: number
}

export interface DsnInput {
  /** This server's name. */
  readonly reportingMta: string
  /** The original envelope sender, who gets the report. */
  readonly to: string
  readonly envid?: string
  readonly arrivalAt: number
  readonly recipients: readonly DsnRecipient[]
  /** RFC 3461 RET; HDRS also applies when the original is larger than `maxFullBytes`. */
  readonly ret: 'FULL' | 'HDRS'
  readonly original: Uint8Array
  readonly now: number
  readonly maxFullBytes?: number
  readonly boundary?: string
  readonly messageId?: string
}

/** No CR, LF or other controls reach a header line (a remote reply text is attacker-controlled). */
const clean = (text: string): string => text.replace(/\p{Cc}+/gu, ' ').trim()

const addressType = (address: string) => (isUtf8(address) ? 'utf-8' : 'rfc822')

const SUBJECTS: Record<DsnAction, string> = {
  failed: 'Undelivered Mail Returned to Sender',
  delayed: 'Delayed Mail (still being retried)',
  delivered: 'Successful Mail Delivery Report',
  relayed: 'Mail Relayed Without Delivery Notification',
}

const SUMMARIES: Record<DsnAction, string> = {
  failed: 'Your message could not be delivered to the following recipients:',
  delayed: 'Delivery of your message is delayed. It will be retried; you need not resend it. Recipients:',
  delivered: 'Your message was delivered to the following recipients:',
  relayed: 'Your message was relayed to a server that does not return delivery notifications. Recipients:',
}

/** RFC 6532 §3.7: a message with UTF-8 header values is a `message/global`. */
const hasUtf8Headers = (original: Uint8Array): boolean => !isAscii(headersOf(original))

function headersOf(original: Uint8Array): Uint8Array {
  const b = Buffer.from(original.buffer, original.byteOffset, original.byteLength)
  const crlf = b.indexOf('\r\n\r\n')
  const lf = b.indexOf('\n\n')
  const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 2 : lf >= 0 ? lf + 1 : b.length
  return b.subarray(0, end)
}

/**
 * RFC 2046 §4.1.2: the lowest charset that fits. Non-ASCII text is quoted-printable: the report is composed before the
 * next hop's 8BITMIME is known, and outbound does not downgrade.
 */
function textPart(text: string): string {
  if (!/[^\p{ASCII}]/u.test(text)) return `Content-Type: text/plain; charset=us-ascii\r\n\r\n${text}`
  const qp = wrap(encode(Buffer.from(text)), 76)
  return `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp}`
}

const diagnostic = (r: Reply, field: (text: string) => string): string =>
  `smtp; ${r.code}${r.enhanced ? ` ${r.enhanced}` : ''} ${field(r.lines.join(' '))}`

/**
 * An RFC 3464 delivery status notification in an RFC 6522 multipart/report. One report covers recipients of one
 * kind; the action of the first recipient names it. UTF-8 recipients use RFC 6533 `message/global-delivery-status`.
 */
export function buildDsn(input: DsnInput): Uint8Array {
  const kind = input.recipients[0]?.action ?? 'failed'
  const boundary = input.boundary ?? `dsn-${randomBytes(12).toString('hex')}`
  const messageId = input.messageId ?? `<${randomBytes(16).toString('hex')}@${input.reportingMta}>`
  const global = input.recipients.some((r) => isUtf8(r.address) || (r.orcpt && isUtf8(r.orcpt.address)))
  const lines: string[] = [
    `From: Mail Delivery System <MAILER-DAEMON@${input.reportingMta}>`,
    `To: <${addressWithALabel(clean(input.to))}>`,
    `Subject: ${SUBJECTS[kind]}`,
    `Date: ${date_to_str(new Date(input.now))}`,
    `Message-ID: ${messageId}`,
    // RFC 3834 §5: an auto-reply must not provoke another one
    'Auto-Submitted: auto-replied',
    'MIME-Version: 1.0',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    '',
    'This is a MIME-encapsulated message.',
    '',
    `--${boundary}`,
  ]
  // RFC 3464 status fields are ASCII; only a report with UTF-8 addresses is `message/global-delivery-status` (RFC 6533 §4.1)
  const field = (text: string) => (global ? clean(text) : asciiText(clean(text)))
  const explanation = [`This is the mail system at ${input.reportingMta}.`, '', SUMMARIES[kind], '']
  for (const r of input.recipients) {
    const why = r.diagnostic
      ? `${r.remoteMta ? `${clean(r.remoteMta)} said: ` : ''}${r.diagnostic.code} ${clean(r.diagnostic.lines.join(' '))}`
      : r.status
    explanation.push(`<${displayAddress(clean(r.address))}>: ${why}`)
  }
  lines.push(textPart(`${explanation.join('\r\n')}\r\n`))
  lines.push(
    `--${boundary}`,
    `Content-Type: message/${global ? 'global-' : ''}delivery-status`,
    ...(global ? ['Content-Transfer-Encoding: 8bit'] : []),
    '',
    `Reporting-MTA: dns; ${input.reportingMta}`,
  )
  if (input.envid) lines.push(`Original-Envelope-Id: ${field(input.envid)}`)
  lines.push(`Arrival-Date: ${date_to_str(new Date(input.arrivalAt))}`)
  for (const r of input.recipients) {
    lines.push('')
    if (r.orcpt) lines.push(`Original-Recipient: ${clean(r.orcpt.type)}; ${clean(r.orcpt.address)}`)
    lines.push(`Final-Recipient: ${addressType(r.address)}; ${clean(r.address)}`, `Action: ${r.action}`)
    lines.push(`Status: ${r.status}`)
    if (r.remoteMta) lines.push(`Remote-MTA: dns; ${field(r.remoteMta)}`)
    if (r.diagnostic) lines.push(`Diagnostic-Code: ${diagnostic(r.diagnostic, field)}`)
    if (r.lastAttemptAt !== undefined) lines.push(`Last-Attempt-Date: ${date_to_str(new Date(r.lastAttemptAt))}`)
    if (r.willRetryUntil !== undefined) lines.push(`Will-Retry-Until: ${date_to_str(new Date(r.willRetryUntil))}`)
  }
  const full = input.ret === 'FULL' && input.original.byteLength <= (input.maxFullBytes ?? 10 * 1024 * 1024)
  const body = full ? input.original : headersOf(input.original)
  const utf8Headers = hasUtf8Headers(input.original)
  const returned = full
    ? utf8Headers
      ? 'message/global'
      : 'message/rfc822'
    : utf8Headers
      ? 'message/global-headers'
      : 'text/rfc822-headers'
  lines.push('', `--${boundary}`, `Content-Type: ${returned}`)
  if (!isAscii(body)) lines.push('Content-Transfer-Encoding: 8bit')
  lines.push('', '')
  const head = Buffer.from(lines.join('\r\n'))
  const tail = Buffer.from(`${body.byteLength && !endsWithNewline(body) ? '\r\n' : ''}\r\n--${boundary}--\r\n`)
  return Buffer.concat([head, body, tail])
}

const endsWithNewline = (b: Uint8Array) => b[b.byteLength - 1] === 0x0a
