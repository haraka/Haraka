import { TextDecoder } from 'node:util'

const decoders = new Map<string, TextDecoder | null>()

function decoderFor(charset: string): TextDecoder | null {
  const label = charset.trim().toLowerCase()
  let d = decoders.get(label)
  if (d === undefined) {
    try {
      d = new TextDecoder(label === 'us-ascii' || label === 'ascii' ? 'windows-1252' : label)
    } catch {
      d = null
    }
    decoders.set(label, d)
  }
  return d
}

export function knownCharset(charset: string): boolean {
  return decoderFor(charset) !== null
}

/** Decodes text in a MIME charset; an unknown charset is read as UTF-8 with replacement characters. */
export function decodeCharset(bytes: Uint8Array, charset: string): string {
  return (decoderFor(charset) ?? (decoderFor('utf-8') as TextDecoder)).decode(bytes)
}

/** Like `decodeCharset`, but null when the bytes are not valid in a known charset (Dovecot then keeps the raw text). */
export function decodeStrict(bytes: Uint8Array, charset: string): string | null {
  const label = charset.trim().toLowerCase()
  if (!knownCharset(label)) return decodeCharset(bytes, label)
  try {
    return new TextDecoder(label === 'us-ascii' || label === 'ascii' ? 'windows-1252' : label, { fatal: true }).decode(
      bytes,
    )
  } catch {
    return null
  }
}
