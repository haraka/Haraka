import { parseAddresses } from './address.ts'
import { all, type HeaderField, last } from './header.ts'
import type { Envelope, EnvelopeAddress } from './imap-shapes.ts'

function addresses(fields: readonly HeaderField[], name: string): EnvelopeAddress[] | null {
  const list = all(fields, name).flatMap((f) => parseAddresses(f.value))
  return list.length ? list : null
}

/** ENVELOPE (RFC 9051 §7.5.2). The last Date/Subject/Message-ID/In-Reply-To counts; address fields are joined. */
export function envelope(fields: readonly HeaderField[]): Envelope {
  const from = addresses(fields, 'from')
  const subject = last(fields, 'subject')?.value
  return {
    date: last(fields, 'date')?.value ?? null,
    subject: subject === undefined ? null : subject.replace(/[ \t]+/g, ' ').replace(/ $/, ''),
    from,
    // RFC 9051 §7.5.2: an absent or empty Sender/Reply-To is the From value
    sender: addresses(fields, 'sender') ?? from,
    replyTo: addresses(fields, 'reply-to') ?? from,
    to: addresses(fields, 'to'),
    cc: addresses(fields, 'cc'),
    bcc: addresses(fields, 'bcc'),
    inReplyTo: last(fields, 'in-reply-to')?.value ?? null,
    messageId: last(fields, 'message-id')?.value ?? null,
  }
}

export const EMPTY_ENVELOPE: Envelope = {
  date: null,
  subject: null,
  from: null,
  sender: null,
  replyTo: null,
  to: null,
  cc: null,
  bcc: null,
  inReplyTo: null,
  messageId: null,
}
