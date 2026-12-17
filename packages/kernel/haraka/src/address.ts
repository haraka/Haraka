import type { Address } from '#core'
import { Address as EmailAddress } from '@haraka/email-address'

export interface AddressOptions {
  /**
   * smtp.ini `[main] postel`, on by default as there: a local part and a path may run to the 998-octet text line of
   * RFC 5321 §4.5.3.1.6 (SRS and VERP senders pass 64 and 256), and any `[IPv6:…]` literal is taken.
   */
  readonly postel?: boolean
}

/** An envelope path as MAIL FROM and RCPT TO carry it, without the angle brackets. */
export const pathAddress = (path: string, postel: boolean): Address =>
  new EmailAddress(`<${path}>`, { postel }) as unknown as Address

/**
 * An envelope address for `setMailFrom`, `addRecipient` and `replaceRecipient`, parsed and checked as the session parses
 * MAIL FROM and RCPT TO. Angle brackets are optional; `''` and `<>` are the null sender. Throws on an invalid address.
 */
export const parseAddress = (text: string, { postel = true }: AddressOptions = {}): Address =>
  pathAddress(text.replace(/^<(.*)>$/s, '$1'), postel)

/** `localPart@domain` as `parseAddress` takes it: a local part that is no dot-atom comes quoted (`"a b"`). */
export const buildAddress = (localPart: string, domain: string, options?: AddressOptions): Address =>
  parseAddress(`${localPart}@${domain}`, options)
