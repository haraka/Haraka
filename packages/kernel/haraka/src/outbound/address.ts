import type { Address } from '#core'
import { addressWithALabel } from '#idna'
import { Address as Parsed } from '@haraka/email-address'

/** An envelope address in core's structural shape; `''` or `<>` is the null sender. */
export function envelopeAddress(text: string): Address {
  const bare = text.startsWith('<') ? text : `<${text}>`
  const a = new Parsed(bare)
  const isNull = a.isNull()
  return {
    address: isNull ? '' : a.address,
    user: isNull ? null : a.user,
    host: isNull ? null : a.host,
    original: bare.slice(1, -1),
    isNull: () => isNull,
    format: () => (isNull ? '<>' : `<${a.address}>`),
  }
}

/** RFC 6531: the address needs SMTPUTF8. */
export const isUtf8 = (address: string): boolean => /[^\p{ASCII}]/u.test(address)

/**
 * RFC 6531 §3.7.1: the form of `address` a peer without SMTPUTF8 can take: the domain as its A-label. Null when the
 * local part is not ASCII (it has no ASCII form).
 */
export function downgradeAddress(address: string): string | null {
  const ascii = addressWithALabel(address)
  return isUtf8(ascii) ? null : ascii
}

/** The domain part, lower-cased; `''` for the null sender. */
export const domainOf = (address: Address): string => (address.host ?? '').toLowerCase()
