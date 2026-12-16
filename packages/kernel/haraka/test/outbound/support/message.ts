import type { BodyStreamOptions, HeaderEditor, HeaderField, MessageBody } from '#core'
import { parseHeaderBlock } from '../../../src/outbound/index.ts'

/** A received message as the core body/header shapes, for plugin tests: headers editable, body streamed in chunks. */
export function messageBody(raw: string | Uint8Array, chunk = 7): MessageBody & { serialize(): Buffer } {
  const bytes = Buffer.from(raw)
  const { fields: parsed, bodyStart } = parseHeaderBlock(bytes)
  const fields: HeaderField[] = parsed.map((f) => ({ name: f.name, raw: f.raw }))
  let body = bytes.subarray(bodyStart)
  const named = (name: string) => fields.filter((f) => f.name.toLowerCase() === name.toLowerCase())
  const headers: HeaderEditor = {
    get: (name) => named(name).map((f) => f.raw.replace(/\r\n[ \t]/g, ' ').trim()),
    first: (name) => headers.get(name)[0],
    decoded: (name) => headers.get(name),
    has: (name) => named(name).length > 0,
    fields: () => fields,
    get size() {
      return bodyStart
    },
    add: (name, value) => void fields.push({ name, raw: ` ${value}` }),
    prepend: (name, value) => void fields.unshift({ name, raw: ` ${value}` }),
    insert: (index, name, value) => void fields.splice(index, 0, { name, raw: ` ${value}` }),
    remove: () => 0,
    replace: (next) => void fields.splice(0, fields.length, ...next),
  }
  const stream = (opts: BodyStreamOptions = {}) => {
    const src = opts.skipHeaders ? body : Buffer.concat([headerBytes(), body])
    let i = 0
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (i >= src.length) return c.close()
        c.enqueue(src.subarray(i, i + chunk))
        i += chunk
      },
    })
  }
  const headerBytes = () => Buffer.from(`${fields.map((f) => `${f.name}:${f.raw}\r\n`).join('')}\r\n`)
  return {
    size: bytes.length,
    complete: true,
    spooled: false,
    headers,
    stream,
    bytes: async () => Buffer.concat([headerBytes(), body]),
    replaceBody: (replacement) => {
      body = Buffer.from(replacement)
    },
    serialize: () => Buffer.concat([headerBytes(), body]),
  }
}
