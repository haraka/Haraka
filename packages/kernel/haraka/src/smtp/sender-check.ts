import type { AccountId, AuthIdentity, Cancellable, Reply, Services } from '#core'
import { checkSubmission, type SendAs, submissionRight } from '#core/submission'
import { type Group, parseFrom, parseSender } from '@haraka/email-address'
import { directoryServiceRef, maskedSendAs } from '#sasl'
import { type SubmissionActor, sendRightsRef } from '../server.ts'
import type { Headers } from './headers.ts'

/**
 * On listeners with `sender_check`, an authenticated session sends only as addresses it owns or holds a send
 * right for (`checkSubmission`, the rule JMAP EmailSubmission uses too).
 */
export interface Submitter {
  readonly sharing: SendAs<SubmissionActor>
  readonly actor: SubmissionActor
  /** The principal's directory addresses. */
  readonly emails: readonly string[]
}

const refuse = (text: string): Reply => ({ code: 550, enhanced: '5.7.1', lines: [text] })

/** The session's actor and send rules; without a store (an MTA-only install) only its own addresses and aliases. */
export async function submitter(services: Services, identity: AuthIdentity, signal: Cancellable): Promise<Submitter> {
  const directory = services.find(directoryServiceRef)
  const emails = [
    ...((await directory?.principal(identity.principal, signal))?.emails ?? []),
    ...(await maskedSendAs(directory, identity.principal, signal)),
  ]
  const sharing = services.find(sendRightsRef)
  if (sharing) return { sharing, actor: await sharing.actor(identity.principal, signal), emails }
  const account = identity.account ?? (identity.principal as string as AccountId)
  return {
    actor: { account },
    emails,
    sharing: {
      async sendAs(_actor, address, signal) {
        const r = await directory?.resolveAddress(address, signal)
        return r?.type === 'principal' && r.principal.id === identity.principal
          ? { allowed: true, account, mode: 'own' }
          : { allowed: false }
      },
    },
  }
}

/** MAIL FROM: null when it may be used. The null reverse-path is not checked. */
export async function checkMailFrom(s: Submitter, address: string, signal: Cancellable): Promise<Reply | null> {
  if (address === '') return null
  return (await submissionRight(s.sharing, s.actor, s.emails, address, signal)) === null
    ? refuse(`<${address}> is not an address you may send as`)
    : null
}

const addressesOf = (parsed: readonly unknown[]): string[] =>
  parsed.flatMap((a) =>
    (a as Group).addresses ? (a as Group).addresses.map((m) => m.address) : [(a as { address: string }).address],
  )

/** Header From and Sender at the end of DATA; adds `Sender:` the actor when it sends on behalf without one. */
export async function checkHeaders(s: Submitter, headers: Headers, signal: Cancellable): Promise<Reply | null> {
  let from: string[]
  let sender: string[]
  try {
    from = headers.get('from').flatMap((v) => addressesOf(parseFrom(v)))
    sender = headers.get('sender').map((v) => parseSender(v).address)
  } catch {
    return refuse('From or Sender is not a valid address')
  }
  // RFC 5322 §3.6: at most one Sender, naming one mailbox
  if (sender.length > 1) return refuse('More than one Sender address')
  const verdict = await checkSubmission(
    s.sharing,
    s.actor,
    s.emails,
    { mailFrom: null, from, sender: sender[0] ?? null },
    signal,
  )
  if (!verdict.ok) {
    if (verdict.address === '')
      return refuse(verdict.field === 'from' ? 'Message has no From address' : 'No address of yours to name in Sender')
    return refuse(
      `${verdict.field === 'from' ? 'From' : 'Sender'} <${verdict.address}> is not an address you may send as`,
    )
  }
  if (verdict.addSender !== null) headers.add('Sender', verdict.addSender)
  return null
}
