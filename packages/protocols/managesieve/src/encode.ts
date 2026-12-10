/** A value in a response line: a string (quoted or literal as needed), raw bytes, or an atom such as `ACTIVE`. */
export type Item = string | Uint8Array | { readonly atom: string }

/** RFC 5804 §1.3 response code: `QUOTA/MAXSIZE`, `TAG "x"`, `SASL "base64"`. */
export interface ResponseCode {
  readonly name: string
  readonly arg?: string
}

export interface Response {
  readonly status: 'OK' | 'NO' | 'BYE'
  readonly code?: ResponseCode
  readonly text?: string
  /** Lines before the status line: capabilities, LISTSCRIPTS names, the GETSCRIPT script. */
  readonly lines?: readonly (readonly Item[])[]
}

const enc = new TextEncoder()

/** RFC 5804 §4 `quoted`: at most 1024 octets of QUOTED-CHAR; NUL, CR and LF force a literal. */
const QUOTED_MAX = 1024

/** `quoted` when it can be, else `literal-s2c`. */
export function encodeString(value: string | Uint8Array): Uint8Array {
  const bytes = typeof value === 'string' ? enc.encode(value) : value
  if (bytes.length <= QUOTED_MAX && !bytes.some((b) => b === 0 || b === 0x0a || b === 0x0d)) {
    const out: number[] = [0x22]
    for (const b of bytes) {
      if (b === 0x22 || b === 0x5c) out.push(0x5c)
      out.push(b)
    }
    out.push(0x22)
    return Uint8Array.from(out)
  }
  return concat([enc.encode(`{${bytes.length}}\r\n`), bytes])
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(parts)
}

const SP = enc.encode(' ')
const CRLF = enc.encode('\r\n')

function encodeItem(item: Item): Uint8Array {
  return typeof item === 'object' && 'atom' in item ? enc.encode(item.atom) : encodeString(item)
}

export function encodeLine(items: readonly Item[]): Uint8Array {
  const parts: Uint8Array[] = []
  for (const [i, item] of items.entries()) {
    if (i) parts.push(SP)
    parts.push(encodeItem(item))
  }
  parts.push(CRLF)
  return concat(parts)
}

/** `OK (CODE arg) "text"` with its preceding lines. */
export function encodeResponse(r: Response): Uint8Array {
  const parts: Uint8Array[] = (r.lines ?? []).map(encodeLine)
  parts.push(enc.encode(r.status))
  if (r.code) {
    parts.push(enc.encode(` (${r.code.name}`))
    if (r.code.arg !== undefined) parts.push(SP, encodeString(r.code.arg))
    parts.push(enc.encode(')'))
  }
  if (r.text !== undefined) parts.push(SP, encodeString(r.text))
  parts.push(CRLF)
  return concat(parts)
}
