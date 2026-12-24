import { messageIndexer, type MimePart, type MimeTree } from '@haraka/message-index'

export interface Parsed {
  /** Header fields in order, folds removed, values still encoded. */
  readonly fields: readonly (readonly [name: string, value: string])[]
  /** Every physical header line, folds kept. */
  readonly lines: readonly string[]
  readonly body: Buffer
  header(name: string): string | undefined
}

/** A message split into header fields and body; only what the tests need. */
export function parse(raw: Uint8Array | string): Parsed {
  const bytes = Buffer.from(raw)
  const end = bytes.indexOf('\r\n\r\n')
  const head = bytes.subarray(0, end < 0 ? bytes.length : end).toString('latin1')
  const lines = head.split('\r\n')
  const fields: [string, string][] = []
  for (const line of lines) {
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const last = fields.at(-1)
      if (last) last[1] += line
      continue
    }
    const colon = line.indexOf(':')
    fields.push([line.slice(0, colon), line.slice(colon + 1).replace(/^ /, '')])
  }
  return {
    fields,
    lines,
    body: bytes.subarray(end < 0 ? bytes.length : end + 4),
    header: (name) => fields.find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1],
  }
}

/** The project's own MIME parser over the whole message: the root part and a reader of decoded bodies. */
export async function mimeTree(raw: Uint8Array | string): Promise<{
  readonly root: MimePart
  decoded(part: MimePart): Promise<Buffer>
}> {
  const bytes = Buffer.from(raw)
  const tree: MimeTree = await messageIndexer.tree(
    (range) =>
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(bytes.subarray(range.start, range.end)))
          c.close()
        },
      }),
    bytes.length,
  )
  return {
    root: tree.root,
    decoded: async (part) => Buffer.from(await new Response(tree.decoded(part)).arrayBuffer()),
  }
}

/** RFC 2047 encoded words decoded without the project's decoder: B and Q, whitespace between words dropped. */
export function decodeEncodedWords(value: string): string {
  let out = ''
  let at = 0
  let afterWord = false
  while (at < value.length) {
    const start = value.indexOf('=?', at)
    const word = start < 0 ? null : /^=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/.exec(value.slice(start))
    if (!word) {
      out += value.slice(at)
      break
    }
    const between = value.slice(at, start)
    if (!(afterWord && between.trim() === '')) out += between
    const [whole, charset, kind, text] = word as unknown as [string, string, string, string]
    const bytes =
      kind.toLowerCase() === 'b'
        ? Buffer.from(text, 'base64')
        : Buffer.from(
            text
              .replace(/_/g, ' ')
              .replace(/=([0-9A-F]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
            'latin1',
          )
    out += new TextDecoder(charset, { fatal: true }).decode(bytes)
    at = start + whole.length
    afterWord = true
  }
  return out
}

/** RFC 2045 §6.7 quoted-printable decoded by the rules, as an independent check of the encoder. */
export function decodeQuotedPrintable(body: string): Buffer {
  const out: number[] = []
  for (const line of body.split('\r\n')) {
    const soft = line.endsWith('=')
    const text = soft ? line.slice(0, -1) : line
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '=') {
        out.push(Number.parseInt(text.slice(i + 1, i + 3), 16))
        i += 2
      } else out.push(text.charCodeAt(i))
    }
    if (!soft) out.push(0x0d, 0x0a)
  }
  out.length -= 2
  return Buffer.from(out)
}

/** Only tab, CR, LF and printable ASCII: what a 7bit message may hold. */
export function isSevenBit(data: Uint8Array | string): boolean {
  for (const b of typeof data === 'string' ? Buffer.from(data, 'latin1') : data)
    if (b > 0x7e || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) return false
  return true
}
