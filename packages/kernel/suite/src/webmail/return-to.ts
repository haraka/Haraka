/**
 * The `return` query of the webmail's address: a same-origin path to open once the visitor is signed in. Null for
 * anything else (another origin, a scheme, a protocol-relative path), so a link cannot send a signed-in user elsewhere.
 */
export function returnTo(value: string | null): string | null {
  if (value === null || !value.startsWith('/') || value.startsWith('//')) return null
  const url = new URL(value, 'https://webmail.invalid')
  return url.origin === 'https://webmail.invalid' ? `${url.pathname}${url.search}${url.hash}` : null
}
