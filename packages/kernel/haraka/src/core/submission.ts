/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import type { AuthIdentity } from './context.ts'
import type { Address } from './envelope.ts'
import type { AccountId } from './ids.ts'
import { createServiceRef } from './services.ts'
import type { Cancellable } from './signal.ts'

/** Submission as an account's addresses: `as` sends with From = the owner; `on-behalf` adds Sender = the actor. */
export type SendRight = 'as' | 'on-behalf'

/** What `sendAs` decides for one From address. */
export type SendPermission =
  | { readonly allowed: true; readonly account: AccountId; readonly mode: 'own' | SendRight }
  | { readonly allowed: false }

/** The send rights the store's `SharingService` grants; `A` is its actor. */
export interface SendAs<A> {
  sendAs(actor: A, address: string, signal?: Cancellable): Promise<SendPermission>
}

/**
 * # Who may send as whom
 *
 * One rule for every submission path: SMTP submission, JMAP EmailSubmission (and MCP through it), iMIP. The actor
 * sends as its own addresses (`ownsAddress`, or an alias the directory resolves to it), or as an account it holds a
 * send right for (`SharingService.sendAs`): `as` sends unchanged, `on-behalf` names the actor in Sender (RFC 5322
 * §3.6.2).
 */

/** An address the actor may send as, and the account it belongs to. */
export interface SubmissionRight {
  readonly mode: 'own' | SendRight
  readonly account: AccountId
}

/** The directory addresses of a principal cover `address`: exactly, or through a `*@domain` entry. */
export function ownsAddress(emails: readonly string[], address: string): boolean {
  const lower = address.toLowerCase()
  return emails.some((e) => {
    const allowed = e.toLowerCase()
    return allowed === lower || (allowed.startsWith('*@') && lower.endsWith(allowed.slice(1)))
  })
}

/** The address a principal is named by in Sender: its first one that is not a `*@domain` entry. */
export function primaryAddress(emails: readonly string[]): string | null {
  return emails.find((e) => !e.startsWith('*@')) ?? null
}

/** How `actor` (whose directory addresses are `emails`) may send as `address`; null: not at all. */
export async function submissionRight<A extends { readonly account: AccountId | null }>(
  sharing: SendAs<A>,
  actor: A,
  emails: readonly string[],
  address: string,
  signal?: Cancellable,
): Promise<SubmissionRight | null> {
  if (actor.account !== null && ownsAddress(emails, address)) return { mode: 'own', account: actor.account }
  const p = await sharing.sendAs(actor, address, signal)
  return p.allowed ? { mode: p.mode, account: p.account } : null
}

/** The addresses of one message as submitted. */
export interface SubmissionAddresses {
  /** The envelope MAIL FROM; null or '' (the null reverse-path) is not checked. */
  readonly mailFrom: string | null
  /** Every address of the header From. */
  readonly from: readonly string[]
  /** The header Sender; null when absent, or when the caller always writes it itself (JMAP). */
  readonly sender: string | null
}

export type SubmissionVerdict =
  | {
      readonly ok: true
      /** The right used for each From address, in order. */
      readonly rights: readonly SubmissionRight[]
      /** Sending on behalf with no Sender given: the message must get `Sender: <this>` (the actor's address). */
      readonly addSender: string | null
    }
  | {
      readonly ok: false
      /** The field holding the address the actor may not use ('' for a missing From). */
      readonly field: 'mail-from' | 'from' | 'sender'
      readonly address: string
    }

/**
 * The submission check: every From address needs a right; a Sender, when given, too, and it must be the
 * actor's own when any From is sent on behalf (no Sender given: `addSender`); MAIL FROM must be one of the From
 * addresses or have a right of its own.
 */
export async function checkSubmission<A extends { readonly account: AccountId | null }>(
  sharing: SendAs<A>,
  actor: A,
  emails: readonly string[],
  message: SubmissionAddresses,
  signal?: Cancellable,
): Promise<SubmissionVerdict> {
  const right = (address: string) => submissionRight(sharing, actor, emails, address, signal)
  if (message.from.length === 0) return { ok: false, field: 'from', address: '' }
  const rights: SubmissionRight[] = []
  for (const address of message.from) {
    const r = await right(address)
    if (r === null) return { ok: false, field: 'from', address }
    rights.push(r)
  }
  const onBehalf = rights.some((r) => r.mode === 'on-behalf')
  let addSender: string | null = null
  if (message.sender !== null) {
    const r = await right(message.sender)
    if (r === null || (onBehalf && r.mode !== 'own')) return { ok: false, field: 'sender', address: message.sender }
  } else if (onBehalf) {
    addSender = primaryAddress(emails)
    if (addSender === null) return { ok: false, field: 'sender', address: '' }
  }
  const mailFrom = message.mailFrom
  if (mailFrom) {
    const lower = mailFrom.toLowerCase()
    if (!message.from.some((a) => a.toLowerCase() === lower) && (await right(mailFrom)) === null)
      return { ok: false, field: 'mail-from', address: mailFrom }
  }
  return { ok: true, rights, addSender }
}

/** One message a user submits outside SMTP (JMAP EmailSubmission), as it would go to the queue. */
export interface FilterSubmission {
  readonly message: Uint8Array
  readonly mailFrom: Address
  readonly rcpts: readonly Address[]
  readonly auth: AuthIdentity
}

/**
 * The MTA's body filters (the `body_filter` hook, so the `footer` plugin) for a message submitted outside SMTP, as for
 * an authenticated SMTP submission: the bytes to queue. Rejects when a filter fails; the message must not be sent.
 */
export interface SubmissionFilter {
  filter(submission: FilterSubmission, signal?: Cancellable): Promise<Uint8Array>
}

/** Provided by the `smtp` service. */
export const submissionFilterRef = createServiceRef<SubmissionFilter>('smtp.submissionFilter')
