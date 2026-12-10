/** A minimal DER reader for the fake CA: enough to take a PKCS#10 request apart (RFC 2986 §4). */

export interface Node {
  readonly tag: number
  /** The whole TLV. */
  readonly raw: Uint8Array
  readonly value: Uint8Array
}

export function read(bytes: Uint8Array, offset = 0): Node {
  const tag = bytes[offset]
  let len = bytes[offset + 1]
  if (tag === undefined || len === undefined) throw new Error('der: truncated')
  let head = 2
  if (len & 0x80) {
    const n = len & 0x7f
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + (bytes[offset + 2 + i] ?? Number.NaN)
    head += n
  }
  const end = offset + head + len
  if (!(end <= bytes.length)) throw new Error('der: length past the end')
  return { tag, raw: bytes.subarray(offset, end), value: bytes.subarray(offset + head, end) }
}

export function children(node: Node): Node[] {
  const out: Node[] = []
  for (let at = 0; at < node.value.length; ) {
    const child = read(node.value, at)
    out.push(child)
    at += child.raw.length
  }
  return out
}

export function oidString(node: Node): string {
  const [first = 0, ...rest] = node.value
  const arcs = [Math.floor(first / 40), first % 40]
  let acc = 0
  for (const b of rest) {
    acc = acc * 128 + (b & 0x7f)
    if (!(b & 0x80)) {
      arcs.push(acc)
      acc = 0
    }
  }
  return arcs.join('.')
}

export const at = (nodes: readonly Node[], i: number): Node => {
  const n = nodes[i]
  if (n === undefined) throw new Error(`der: element ${i} missing`)
  return n
}
