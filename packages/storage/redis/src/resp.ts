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
const INCOMPLETE = Symbol('incomplete')
type Parsed = { value: RespValue; end: number } | typeof INCOMPLETE

function parseAt(buf: Buffer, at: number): Parsed {
  const eol = buf.indexOf('\r\n', at)
  if (eol < 0) return INCOMPLETE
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
      if (buf.length < next + len + 2) return INCOMPLETE
      return { value: buf.toString('utf8', next, next + len), end: next + len + 2 }
    }
    case '*': {
      const count = Number(line)
      if (count < 0) return { value: null, end: next }
      const items: RespValue[] = []
      let end = next
      for (let i = 0; i < count; i++) {
        const item = parseAt(buf, end)
        if (item === INCOMPLETE) return INCOMPLETE
        items.push(item.value)
        end = item.end
      }
      return { value: items, end }
    }
    default:
      throw new RespError(`RESP: unexpected type byte ${JSON.stringify(type)}`)
  }
}

/** Feed it socket chunks; it returns every reply completed so far. Throws RespError on a protocol violation. */
export function createRespParser(): (chunk: Buffer) => RespValue[] {
  let buf: Buffer = Buffer.alloc(0)
  return (chunk) => {
    if (buf.length + chunk.length > MAX_RESP_BYTES) throw new RespError('RESP reply too large')
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    const values: RespValue[] = []
    let at = 0
    for (;;) {
      const parsed = parseAt(buf, at)
      if (parsed === INCOMPLETE) break
      values.push(parsed.value)
      at = parsed.end
    }
    buf = buf.subarray(at)
    return values
  }
}
