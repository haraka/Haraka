import { createHash, randomBytes } from 'node:crypto'
import { parseAddresses } from '@haraka/message-index'
import { datePart } from './date.ts'
import type { SieveEnvelope, SieveResultAction } from './interpreter.ts'
import { addressesOf, fieldValue, type SieveMessage } from './message.ts'
import { encodeAddressValue, encodeHeaderValue } from './mime-encode.ts'

export type VacationAction = Extract<SieveResultAction, { action: 'vacation' }>

/** A message Sieve sends on the user's behalf (vacation, notify, or imapsieve redirect). */
export interface OutgoingMessage {
  /** The envelope sender; empty for the null reverse-path. */
  readonly from: string
  readonly to: readonly string[]
  readonly bytes: Uint8Array
  readonly kind: 'vacation' | 'notify' | 'redirect'
}

/** RFC 5230 §4.6: local parts of automated senders, and list-software patterns. */
const AUTOMATED =
  /^(mailer-daemon|listserv|majordomo|owner-.*|.*-request|.*-owner|no-?reply|do-?not-?reply|bounces?(\+.*)?)$/i
const LIST_HEADERS = [
  'list-id',
  'list-help',
  'list-subscribe',
  'list-unsubscribe',
  'list-post',
  'list-owner',
  'list-archive',
]
const RECIPIENT_HEADERS = ['to', 'cc', 'bcc', 'resent-to', 'resent-cc', 'resent-bcc']

const lower = (s: string) => s.toLowerCase()

/** Why no response goes out (RFC 5230 §4.5-4.6, RFC 3834 §2), or null when one may. */
export function vacationRefusal(msg: SieveMessage, envelope: SieveEnvelope, own: readonly string[]): string | null {
  const sender = envelope.from
  if (!sender) return 'null sender'
  const local = sender.slice(0, sender.lastIndexOf('@'))
  if (AUTOMATED.test(local)) return 'automated sender'
  const mine = new Set(own.map(lower))
  if (mine.has(lower(sender))) return 'sender is the recipient'
  const names = new Set(msg.headers.map((h) => lower(h.name)))
  if (LIST_HEADERS.some((h) => names.has(h))) return 'list message'
  for (const h of msg.headers) {
    const name = lower(h.name)
    const value = lower(fieldValue(h))
    if (name === 'auto-submitted' && !/^no\b/.test(value)) return 'auto-submitted'
    if (name === 'precedence' && ['bulk', 'list', 'junk'].includes(value)) return `precedence ${value}`
  }
  const addressed = msg.headers
    .filter((h) => RECIPIENT_HEADERS.includes(lower(h.name)))
    .some((h) => addressesOf(fieldValue(h)).some((a) => mine.has(lower(a.address))))
  if (!addressed) return 'not addressed to the recipient'
  return null
}

/** RFC 5230 §4.2: one response per handle and sender in each period. */
export function vacationTrackingId(action: VacationAction, sender: string): string {
  return `vacation:${createHash('sha256')
    .update(`${action.handle}\u0000${lower(sender)}`)
    .digest('hex')}`
}

export interface ReplyOptions {
  /** The script owner's address, for From when `:from` is absent or not one of `own`. */
  readonly owner: string
  readonly own: readonly string[]
  /** Host name for the Message-ID. */
  readonly me: string
  readonly now: number
  /** BCP 47 tag of the text the script wrote or the defaults: written as Content-Language (RFC 3282). */
  readonly language?: string
  /** The Subject of a response to a message without one; the owner's language where the caller knows it. */
  readonly automatedReply?: string
  /** The Subject of a notification when the script and the message give none. */
  readonly newMail?: string
}

/**
 * `:from` when it is one mailbox, one of the owner's addresses; otherwise the owner. Anything else would let a script
 * forge senders, also as a second address beside an own one.
 */
export function ownFrom(from: string | null, opts: Pick<ReplyOptions, 'owner' | 'own'>): string {
  const [address, ...more] = from && parseAddresses(from).length === 1 ? addressesOf(from) : []
  return address && !more.length && opts.own.some((o) => lower(o) === lower(address.address))
    ? (from as string)
    : opts.owner
}

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n')

/** RFC 5322 date in UTC. */
export const rfcDate = (ms: number) => datePart(ms, 0, 'std11') as string

/** RFC 5230 §5: the response message. */
export function vacationReply(
  action: VacationAction,
  msg: SieveMessage,
  envelope: SieveEnvelope,
  opts: ReplyOptions,
): OutgoingMessage {
  const first = (name: string) => {
    const f = msg.headers.find((h) => lower(h.name) === name)
    return f ? fieldValue(f) : null
  }
  const subject =
    action.subject ??
    (first('subject') === null ? (opts.automatedReply ?? 'Automated reply') : `Auto: ${first('subject')}`)
  // the :from address must be the owner's: anything else would let a script forge senders
  const from = ownFrom(action.from, opts)
  const messageId = first('message-id')
  const references = first('references')
  const head = [
    `From: ${encodeAddressValue(from, 6)}`,
    `To: <${envelope.from}>`,
    `Subject: ${encodeHeaderValue(subject, 9)}`,
    `Date: ${rfcDate(opts.now)}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${opts.me}>`,
    ...(messageId ? [`In-Reply-To: ${messageId}`] : []),
    ...(messageId ? [`References: ${references ? `${references} ` : ''}${messageId}`] : []),
    'Auto-Submitted: auto-replied (vacation)',
    'MIME-Version: 1.0',
  ]
  const body = action.mime ? crlf(action.reason) : textEntity(action.reason, opts.language)
  // RFC 5230 §5.1: the envelope sender is null
  return {
    from: '',
    to: [envelope.from],
    bytes: new TextEncoder().encode(`${head.join('\r\n')}\r\n${body}`),
    kind: 'vacation',
  }
}

const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/

/** A text/plain entity: 7bit when ASCII, else quoted-printable UTF-8. */
export function textEntity(text: string, language?: string): string {
  const body = crlf(text)
  if (language !== undefined && !LANGUAGE_TAG.test(language))
    throw new RangeError(`${JSON.stringify(language)} is not a language tag`)
  const tag = language ? `Content-Language: ${language}\r\n` : ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 7bit means printable ASCII plus CR LF and tab
  if (/^[\x09\x0a\x0d\x20-\x7e]*$/.test(body) && !body.split('\r\n').some((l) => l.length > 998))
    return `${tag}Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${body}`
  return `${tag}Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(body)}`
}

export function quotedPrintable(text: string): string {
  const lines = text.split('\r\n')
  return lines
    .map((line) => {
      let out = ''
      let width = 0
      const bytes = new TextEncoder().encode(line)
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i] as number
        const last = i === bytes.length - 1
        const plain = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last)
        const piece = plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`
        if (width + piece.length > 75) {
          out += '=\r\n'
          width = 0
        }
        out += piece
        width += piece.length
      }
      return out
    })
    .join('\r\n')
}
