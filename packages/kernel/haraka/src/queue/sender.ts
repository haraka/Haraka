import type { JsonValue } from '#core'
import { get_organizational_domain, ready as tldReady } from '@haraka/tld'
import type { QueueItem } from './item.ts'

/**
 * How the envelope sender of a received message was verified. The SMTP session writes it into the transaction notes
 * under `SENDER_AUTH_NOTE` before the queue hook, so it travels in the queue item (and in forwards made from it).
 */
// a type alias, so it is assignable to the notes' JsonValue
export type SenderAuth = {
  readonly verified: boolean
  /** `auth`: an authenticated client; `relay`: a relaying (trusted) client; `spf`: SPF pass; `dkim`: aligned DKIM pass. */
  readonly by: 'auth' | 'relay' | 'spf' | 'dkim' | null
  /** The SPF result for MAIL FROM; null when SPF did not run. */
  readonly spf: string | null
  /** The domains of passing DKIM signatures; absent in notes written before it was recorded. */
  readonly dkim?: readonly string[]
}

export const SENDER_AUTH_NOTE = 'sender_auth'

/** `outbound.ini [dsn] unverified`: whether automatic mail goes to an unverified envelope sender. */
export type UnverifiedPolicy = 'drop' | 'send'

/** True when DKIM domain `d` may speak for `domain`: the same name or a parent of it (whoever holds `d` holds both). */
export const dkimAligned = (d: string, domain: string): boolean => {
  const a = d.toLowerCase().replace(/\.$/, '')
  const b = domain.toLowerCase().replace(/\.$/, '')
  return a !== '' && (a === b || b.endsWith(`.${a}`))
}

/** The verdict for one transaction; `dkimPass` lists the domains of passing DKIM signatures. */
export function senderAuth(input: {
  readonly authenticated: boolean
  readonly relaying: boolean
  readonly mailFrom: string
  readonly spf: string | null
  readonly dkimPass: readonly string[]
}): SenderAuth {
  const domain = input.mailFrom.slice(input.mailFrom.lastIndexOf('@') + 1)
  const by: SenderAuth['by'] = input.authenticated
    ? 'auth'
    : input.relaying
      ? 'relay'
      : input.spf === 'pass'
        ? 'spf'
        : input.mailFrom !== '' && input.dkimPass.some((d) => dkimAligned(d, domain))
          ? 'dkim'
          : null
  return { verified: by !== null, by, spf: input.spf, dkim: input.dkimPass }
}

const isRecord = (v: JsonValue | undefined): v is Record<string, JsonValue> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * True when the item's envelope sender is verified. Without a note, mail from an authenticated client or made here
 * (no remote IP: JMAP, Sieve, DSNs, v3 `send_email`) is; mail received unauthenticated is not.
 */
export function senderVerified(item: Pick<QueueItem, 'notes' | 'origin'>): boolean {
  const note = item.notes[SENDER_AUTH_NOTE]
  if (isRecord(note) && typeof note.verified === 'boolean') return note.verified
  return item.origin.auth !== null || item.origin.remoteIp === null
}

/** May this server send automatic mail (a DSN, a vacation response, a relayed bounce) to the item's envelope sender? */
export const mayReply = (item: Pick<QueueItem, 'notes' | 'origin'>, policy: UnverifiedPolicy): boolean =>
  policy === 'send' || senderVerified(item)

const orgDomain = (domain: string) => {
  const host = domain.toLowerCase().replace(/\.$/, '')
  // without a public suffix (corp.local) a name is its own Organizational Domain
  return get_organizational_domain(host) ?? host
}

/**
 * True when the RFC 5322 From address `from` is vouched for by this delivery's own checks: an SPF pass for an
 * envelope sender, or a passing DKIM signature, in the same Organizational Domain (relaxed alignment, RFC 7489 §3.1).
 */
export async function fromAligned(item: Pick<QueueItem, 'notes' | 'mailFrom'>, from: string): Promise<boolean> {
  const note = item.notes[SENDER_AUTH_NOTE]
  const at = from.lastIndexOf('@')
  if (!isRecord(note) || at < 0) return false
  // before the suffix lists load every name is its own Organizational Domain, which aligns too little
  await tldReady
  const author = orgDomain(from.slice(at + 1))
  const envelope = item.mailFrom.host
  if (note.spf === 'pass' && envelope && orgDomain(envelope) === author) return true
  const dkim = Array.isArray(note.dkim) ? note.dkim : []
  return dkim.some((d) => typeof d === 'string' && d !== '' && orgDomain(d) === author)
}

/** For log lines: why a sender counts as unverified. */
export function unverifiedReason(item: Pick<QueueItem, 'notes'>): string {
  const note = item.notes[SENDER_AUTH_NOTE]
  const spf = isRecord(note) && typeof note.spf === 'string' ? note.spf : 'none'
  return `sender not verified (unauthenticated, spf=${spf}, no aligned DKIM pass)`
}
