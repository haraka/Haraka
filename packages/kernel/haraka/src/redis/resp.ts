/** RESP2 (the Redis serialization protocol): command encoding and an incremental reply parser. */
export type RespValue = string | number | null | RespError | RespValue[]

export class RespError extends Error {
  override name = 'RespError'
}

export function encodeCommand(args: readonly string[]): string {
  let out = `*${args.length}\r\n`
  for (const arg of args) out += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`
  return out
}

/** A reply, and the bytes buffered for an incomplete one, from a hostile or broken server cannot exhaust memory. */
const MAX_RESP_BYTES = 16 << 20
/** An incomplete reply: `need` is the buffer length below which parsing again cannot finish it. */
type Parsed = { value: RespValue; end: number } | { need: number }

function parseAt(buf: Buffer, at: number): Parsed {
  const eol = buf.indexOf('\r\n', at)
  if (eol < 0) return { need: buf.length + 1 }
  const type = String.fromCharCode(buf[at] as number)
  const line = buf.toString('utf8', at + 1, eol)
  const next = eol + 2
  switch (type) {
    case '+':
      return { value: line, end: next }
    case '-':
      return { value: new RespError(line), end: next }
    case ':':
      return { value: Number(line), end: next }
    case '$': {
      const len = Number(line)
      if (len < 0) return { value: null, end: next }
      if (!Number.isSafeInteger(len) || len > MAX_RESP_BYTES)
        throw new RespError(`RESP bulk string too large (${len} bytes)`)
      if (buf.length < next + len + 2) return { need: next + len + 2 }
      return { value: buf.toString('utf8', next, next + len), end: next + len + 2 }
    }
    case '*': {
      const count = Number(line)
      if (count < 0) return { value: null, end: next }
      const items: RespValue[] = []
      let end = next
      for (let i = 0; i < count; i++) {
        const item = parseAt(buf, end)
        if ('need' in item) return item
        items.push(item.value)
        end = item.end
      }
      return { value: items, end }
    }
    default:
      throw new RespError(`RESP: unexpected type byte ${JSON.stringify(type)}`)
  }
}

/**
 * Feed it socket chunks; it returns every reply completed so far. Throws RespError on a protocol violation. Chunks
 * are joined, and the reply parsed again, only once enough bytes arrived to finish it: a large reply costs linear time.
 */
export function createRespParser(): (chunk: Buffer) => RespValue[] {
  let parts: Buffer[] = []
  let size = 0
  let need = 0
  return (chunk) => {
    if (size + chunk.length > MAX_RESP_BYTES) throw new RespError('RESP reply too large')
    parts.push(chunk)
    size += chunk.length
    if (size < need) return []
    const buf = parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts, size)
    const values: RespValue[] = []
    let at = 0
    for (;;) {
      const parsed = parseAt(buf, at)
      if ('need' in parsed) {
        need = parsed.need - at
        break
      }
      values.push(parsed.value)
      at = parsed.end
    }
    const rest = buf.subarray(at)
    parts = rest.length ? [rest] : []
    size = rest.length
    return values
  }
}
