import type { CredentialProbe } from '@haraka/core'

/**
 * The password of a PLAIN (RFC 4616: `authzid NUL authcid NUL passwd`) or LOGIN (username, then password) exchange,
 * kept in a closure: plugins can ask whether mail contains it, never read it. Other mechanisms carry no password.
 */
export function credentialProbe(
  user: string,
  mechanism: string,
  responses: readonly Uint8Array[],
): CredentialProbe | null {
  const text = responses.map((r) => Buffer.from(r).toString('utf8'))
  const password = mechanism === 'PLAIN' ? text[0]?.split('\0')[2] : mechanism === 'LOGIN' ? text[1] : undefined
  if (!password) return null
  // v3 prevent_credential_leaks: the local part of a qualified login, the domain optional
  const local = (user.indexOf('@') > 0 ? user.slice(0, user.indexOf('@')) : user).toLowerCase()
  return Object.freeze({
    user,
    appearsIn: (body: string) => body.includes(password) && body.toLowerCase().includes(local),
  })
}
