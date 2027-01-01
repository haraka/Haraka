import type { Locale } from 'haraka/i18n'
import { authenticates, resinfos } from '../dav/scheduling/auth-results.ts'
import type { Appearance } from './appearance.ts'
import type { Labels } from './labels.ts'
import { trustedAuthResults } from './cal/invite.ts'
import type { Email } from './jmap/types.ts'

/** When a message's remote images load without asking: never, always, or from people the user knows. */
export type RemoteImages = 'ask' | 'always' | 'known'

/** The webmail's per-user settings (JMAP `WebmailSettings`). */
export interface WebmailSettings {
  readonly remoteImages: RemoteImages
  /** From addresses whose images always load, lower case. */
  readonly remoteImageSenders: readonly string[]
  /** `''` follows the browser; else the locale of every device of this user. */
  readonly language: '' | Locale
  /** The display preferences the user has chosen; a key they have not chosen is absent. */
  readonly appearance: Readonly<Partial<Appearance>>
  /** The labels' names, colours and icons by slug. */
  readonly labels: Labels
}

export const DEFAULT_SETTINGS: WebmailSettings = {
  remoteImages: 'ask',
  remoteImageSenders: [],
  language: '',
  appearance: {},
  labels: {},
}

/** A message's From address, lower case, and whether this server's checks show it is not forged. */
export interface Sender {
  readonly address: string
  readonly verified: boolean
}

const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1).toLowerCase()

/**
 * Whether an Authentication-Results value vouches for the From domain: DMARC pass, or DKIM or SPF passing for that
 * same domain (strict alignment, RFC 7489 §3.1).
 */
export function fromAligned(value: string, fromDomain: string): boolean {
  if (authenticates(value, fromDomain)) return true
  const domain = fromDomain.toLowerCase()
  return resinfos(value.replace(/\r?\n[ \t]+/g, ' ')).some(
    (r) => r.method === 'spf' && r.result === 'pass' && domainOf(r.props.get('smtp.mailfrom') ?? '') === domain,
  )
}

/** The message's sender, verified by the topmost Authentication-Results field when one of `trusted` wrote it. */
export function senderOf(email: Email, trusted: readonly string[]): Sender | null {
  const address = email.from?.[0]?.email.toLowerCase() ?? ''
  if (!address.includes('@')) return null
  const ours = trustedAuthResults(email, trusted)
  return { address, verified: ours !== null && fromAligned(ours, domainOf(address)) }
}

/**
 * Whether the remote images load without asking. The allow list and "people I know" match the From address, which a
 * sender can forge, so they count only for a verified sender.
 */
export function loadsRemoteImages(settings: WebmailSettings, sender: Sender | null, known: boolean): boolean {
  if (settings.remoteImages === 'always') return true
  if (sender === null || !sender.verified) return false
  return settings.remoteImageSenders.includes(sender.address) || (settings.remoteImages === 'known' && known)
}

/** Whether the answer depends on `known`, so the lookup is worth making. */
export const needsKnown = (settings: WebmailSettings, sender: Sender | null): boolean =>
  settings.remoteImages === 'known' &&
  sender?.verified === true &&
  !settings.remoteImageSenders.includes(sender.address)

/** The CSP source admitting every proxy path (`<prefix>/image/<mac>/<url>`) as resolved against `base`. */
export function proxySource(signedPath: string, base: string): string {
  return new URL(`${signedPath.split('/').slice(0, -2).join('/')}/`, base).href
}
