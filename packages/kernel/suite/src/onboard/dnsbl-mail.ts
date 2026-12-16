import type { Cancellable } from 'haraka/core'
import type { DirectoryAdmin } from 'haraka/sasl'
import type { DnsblChange } from './dnsbl-monitor.ts'

export interface DnsblNoticeInput {
  /** The server's name (config/me): the sender's domain and the subject's tag. */
  readonly me: string
  readonly to: readonly string[]
  readonly changes: readonly DnsblChange[]
  readonly date: Date
  readonly messageId: string
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function subject(me: string, changes: readonly DnsblChange[]): string {
  const [only] = changes
  if (changes.length === 1 && only)
    return `[${me}] ${only.address} ${only.listed ? 'is listed on' : 'is no longer listed on'} ${only.list}`
  const listed = changes.filter((c) => c.listed).length
  const delisted = changes.length - listed
  const parts = [
    ...(listed ? [count(listed, 'new listing', 'new listings')] : []),
    ...(delisted ? [count(delisted, 'delisting', 'delistings')] : []),
  ]
  return `[${me}] Blocklists: ${parts.join(', ')}`
}

function describe(c: DnsblChange): string[] {
  if (!c.listed) return [`NO LONGER LISTED: ${c.address} on ${c.list}`]
  return [
    `LISTED: ${c.address} on ${c.list}`,
    ...c.answers.map((a, i) => `  ${a}${c.meanings[i] ? `: ${c.meanings[i]}` : ''}`),
    ...(c.delist ? [`  Removal: ${c.delist}`] : []),
  ]
}

/**
 * The operators' mail about blocklist changes of the server's own addresses (RFC 3834 `auto-generated`). Every value
 * in it comes from config and from answers checked to be addresses, so it is plain ASCII.
 */
export function dnsblNotice(o: DnsblNoticeInput): Uint8Array {
  const listed = o.changes.some((c) => c.listed)
  const lines = [
    `From: Haraka on ${o.me} <MAILER-DAEMON@${o.me}>`,
    `To: ${o.to.join(', ')}`,
    `Subject: ${subject(o.me, o.changes)}`,
    `Date: ${o.date.toUTCString()}`,
    `Message-ID: ${o.messageId}`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=us-ascii',
    'Content-Transfer-Encoding: 7bit',
    '',
    `The DNS blocklist checks of ${o.me}'s sending addresses changed:`,
    '',
    ...o.changes.flatMap((c) => [...describe(c), '']),
    ...(listed
      ? [
          'Receivers that use a list reject mail from its listed addresses, or file it as spam. Find the cause',
          'first (a compromised account or password, an open relay, a web form that mails anyone), then ask',
          'the list for removal.',
          '',
        ]
      : []),
    "The admin UI's Domains page shows every address and list; a listing can be muted there.",
  ]
  return Buffer.from(`${lines.join('\r\n')}\r\n`)
}

/**
 * Who the blocklist mail goes to: every enabled operator with an address, else (no directory, or no operator with one)
 * `postmaster`.
 */
export async function operatorRecipients(
  admin: Pick<DirectoryAdmin, 'listPrincipals'> | undefined,
  postmaster: string,
  signal?: Cancellable,
): Promise<string[]> {
  const out: string[] = []
  let after: string | undefined
  while (admin) {
    const page = await admin.listPrincipals({ limit: 1000, ...(after ? { after } : {}) }, signal)
    for (const p of page.items) {
      if (p.disabled || !p.roles?.includes('operator')) continue
      const address = p.emails[0] ?? (p.name.includes('@') ? p.name : null)
      if (address) out.push(address)
    }
    if (!page.next) break
    after = page.next
  }
  return out.length ? out : [postmaster]
}
