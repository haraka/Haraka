import type { Address } from '@haraka/core'

/** An `Address` from a bare `user@host` (no angle brackets); the host is lower-cased, the local part kept as sent. */
export function toAddress(raw: string): Address {
  const at = raw.lastIndexOf('@')
  const user = at < 0 ? raw || null : raw.slice(0, at)
  const host = at < 0 ? null : raw.slice(at + 1).toLowerCase()
  const address = host === null ? raw : `${user}@${host}`
  return { address, user, host, original: raw, isNull: () => raw === '', format: () => `<${address}>` }
}

/** Splits `user+detail@host` (RFC 5233 subaddress) at the first separator. */
export function splitDetail(address: string, separator: string): { base: string; detail: string } | null {
  const at = address.lastIndexOf('@')
  const local = at < 0 ? address : address.slice(0, at)
  const i = local.indexOf(separator)
  if (i <= 0) return null
  return { base: `${local.slice(0, i)}${address.slice(local.length)}`, detail: local.slice(i + separator.length) }
}
