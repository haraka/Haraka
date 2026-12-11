import { randomBytes } from 'node:crypto'
import type { SieveEnvelope, SieveResultAction } from './interpreter.ts'
import { mailtoRecipients } from './interpreter.ts'
import { addressesOf, fieldValue, type SieveMessage } from './message.ts'
import { encodeHeaderValue } from './mime-encode.ts'
import { type OutgoingMessage, ownFrom, type ReplyOptions, rfcDate, textEntity } from './vacation.ts'

export type NotifyAction = Extract<SieveResultAction, { action: 'notify' }>

/** The logging a handler gets; haraka's `Logger` is one. */
export interface NotifyLog {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface NotifyContext {
  /** The account the message is delivered to. */
  readonly account: string
  readonly me: string
  readonly now: number
  readonly log: NotifyLog
  readonly signal?: AbortSignal
}

/** RFC 5435: pluggable handler for a notification URI scheme (such as `xmpp` or `webhook`). */
export interface NotifyMethodHandler {
  readonly scheme: string
  validate(uri: string): boolean
  capability(uri: string, name: string): string | null | Promise<string | null>
  send(action: NotifyAction, message: SieveMessage, envelope: SieveEnvelope, ctx: NotifyContext): Promise<void>
}

/** RFC 5436 §2.7: why no notification goes out, or null. */
export function notifyRefusal(msg: SieveMessage): string | null {
  for (const h of msg.headers)
    if (h.name.toLowerCase() === 'auto-submitted' && !/^no\b/i.test(fieldValue(h))) return 'auto-submitted'
  return null
}

/** URI headers of a mailto URI (RFC 6068), names lower-cased. */
function uriHeaders(uri: string): Map<string, string> {
  const out = new Map<string, string>()
  const q = uri.indexOf('?')
  if (q < 0) return out
  for (const pair of uri.slice(q + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    try {
      out.set(decodeURIComponent(pair.slice(0, eq)).toLowerCase(), decodeURIComponent(pair.slice(eq + 1)))
    } catch {
      // a malformed escape: the header is ignored
    }
  }
  return out
}

/** RFC 5436 §2.7: the notification message for a `mailto:` method. */
export function notifyMessage(
  action: NotifyAction,
  msg: SieveMessage,
  envelope: SieveEnvelope,
  opts: ReplyOptions,
): OutgoingMessage {
  const headers = uriHeaders(action.method)
  const to = mailtoRecipients(action.method)
  const cc = headers.has('cc') ? addressesOf(headers.get('cc') as string).map((a) => a.address) : []
  const from = ownFrom(action.from, opts)
  const original = msg.headers.find((h) => h.name.toLowerCase() === 'subject')
  const subject = action.message ?? headers.get('subject') ?? (original ? fieldValue(original) : 'New mail')
  const messageId = msg.headers.find((h) => h.name.toLowerCase() === 'message-id')
  const head = [
    `From: ${encodeHeaderValue(from, 6)}`,
    `To: ${to.join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
    `Subject: ${encodeHeaderValue(subject, 9)}`,
    `Date: ${rfcDate(opts.now)}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${opts.me}>`,
    ...(messageId ? [`References: ${fieldValue(messageId)}`] : []),
    'Auto-Submitted: auto-notified',
    ...(action.importance === '1' ? ['Importance: high', 'X-Priority: 1'] : []),
    ...(action.importance === '3' ? ['Importance: low', 'X-Priority: 5'] : []),
    'MIME-Version: 1.0',
  ]
  const body = textEntity(headers.get('body') ?? subject)
  const sender = addressesOf(from)[0]?.address ?? opts.owner
  return {
    // RFC 5436 §2.7: a null sender stays null, against loops
    from: envelope.from === '' ? '' : sender,
    to: [...to, ...cc],
    bytes: new TextEncoder().encode(`${head.join('\r\n')}\r\n${body}`),
    kind: 'notify',
  }
}
