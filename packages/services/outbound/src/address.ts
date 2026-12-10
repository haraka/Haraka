import type { Address } from '@haraka/core'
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

/** The domain part, lower-cased; `''` for the null sender. */
export const domainOf = (address: Address): string => (address.host ?? '').toLowerCase()
