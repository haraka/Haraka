const ALPHABET = /^[A-Za-z0-9_-]*$/

export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

/**
 * Decodes unpadded base64url (RFC 4648 §5). Node's own decoder skips foreign characters silently, so the alphabet is
 * checked first: a mangled key must fail here, not as a wrong-key error later.
 */
export function fromBase64url(text: string): Uint8Array {
  if (!ALPHABET.test(text) || text.length % 4 === 1) throw new TypeError('invalid base64url')
  return new Uint8Array(Buffer.from(text, 'base64url'))
}
