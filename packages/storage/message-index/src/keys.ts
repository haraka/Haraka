import { decodeWords } from './encoded-word.ts'
import { casemap } from './collation.ts'
import { parseDate } from './date.ts'
import type { Envelope, EnvelopeAddress } from './imap-shapes.ts'
import type { SortKeys, ThreadKeys } from './index-schema.ts'
import { baseSubject } from './subject.ts'

/** The first address; for group syntax its start marker, whose `mailbox` is the group name (as Dovecot sorts). */
function firstMailbox(list: readonly EnvelopeAddress[] | null): EnvelopeAddress | undefined {
  return list?.[0]
}

function addrSpec(a: EnvelopeAddress): string {
  return `${a.mailbox}@${a.host}`
}

/** RFC 5957 §3: the decoded display-name, or the addr-spec when there is none. */
function display(list: readonly EnvelopeAddress[] | null): string {
  const a = firstMailbox(list)
  if (!a) return ''
  if (a.host === null) return casemap(a.mailbox ?? '')
  return casemap(a.name ? decodeWords(a.name) : addrSpec(a))
}

export function sortKeys(env: Envelope, size: number, internalDate: number): SortKeys {
  const mailbox = (list: readonly EnvelopeAddress[] | null) => casemap(firstMailbox(list)?.mailbox ?? '')
  return {
    arrival: internalDate,
    cc: mailbox(env.cc),
    date: sentDate(env, internalDate),
    from: mailbox(env.from),
    size,
    subject: casemap(baseSubject(env.subject ?? '').subject),
    to: mailbox(env.to),
    displayFrom: display(env.from),
    displayTo: display(env.to),
  }
}

/** RFC 5256 §3: the Date: header, or INTERNALDATE when it is missing or unparsable. */
export function sentDate(env: Envelope, internalDate: number): number {
  return (env.date === null ? null : parseDate(env.date)) ?? internalDate
}

/** `<id>` tokens in a Message-ID/In-Reply-To/References value, whitespace and comments removed (RFC 5322 §3.6.4). */
export function messageIds(text: string): string[] {
  return [...text.replace(/\([^()]*\)/g, '').matchAll(/<([^<>]*)>/g)]
    .map((m) => (m[1] as string).replace(/[\s"]/g, ''))
    .filter((id) => id.length > 0)
    .map((id) => `<${id}>`)
}

export function threadKeys(env: Envelope, references: string | null, internalDate: number): ThreadKeys {
  const base = baseSubject(env.subject ?? '')
  return {
    messageId: messageIds(env.messageId ?? '')[0] ?? null,
    inReplyTo: messageIds(env.inReplyTo ?? '')[0] ?? null,
    references: messageIds(references ?? ''),
    baseSubject: casemap(base.subject),
    isReply: base.isReply,
    date: sentDate(env, internalDate),
  }
}
