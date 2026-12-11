/** The header block of a message (up to the blank line), read from the start of a stream and capped. */
export async function readHeaderBlock(stream: ReadableStream<Uint8Array>, max = 256 * 1024): Promise<string> {
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
      size += value.byteLength
      const text = Buffer.concat(chunks).toString('latin1')
      const end = text.search(/\r?\n\r?\n/)
      if (end >= 0) return text.slice(0, end)
      if (size >= max) return text
    }
    return Buffer.concat(chunks).toString('latin1')
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/** RFC 8689 §5: a `TLS-Required: No` field (case-insensitive, folding allowed). */
export const tlsRequiredNo = (headers: string): boolean =>
  /(^|\n)TLS-Required:[ \t]*(\r?\n[ \t]+)?No[ \t]*(\r?$|\r?\n)/im.test(headers)

/** Header fields as (lower-case name, unfolded value), in order. */
function fields(headers: string): [string, string][] {
  const out: [string, string][] = []
  for (const line of headers.split(/\r?\n/)) {
    const last = out.at(-1)
    if ((line.startsWith(' ') || line.startsWith('\t')) && last) last[1] += line
    else {
      const colon = line.indexOf(':')
      if (colon > 0) out.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1)])
    }
  }
  return out
}

/** The first `name` field's value, trimmed; null without one. */
export function headerValue(headers: string, name: string): string | null {
  const lower = name.toLowerCase()
  return (
    fields(headers)
      .find(([n]) => n === lower)?.[1]
      .trim() ?? null
  )
}

/**
 * The message without its `name` fields (folded lines included). Only the header block is buffered, up to `max`; a
 * longer one passes through unchanged.
 */
export function stripHeader(
  body: ReadableStream<Uint8Array>,
  name: string,
  max = 256 * 1024,
): ReadableStream<Uint8Array> {
  const lower = `${name.toLowerCase()}:`
  let head: Buffer | null = Buffer.alloc(0)
  const strip = (block: Buffer): Buffer => {
    const lines = block.toString('latin1').split('\n')
    const kept: string[] = []
    let dropping = false
    for (const line of lines) {
      const folded = line.startsWith(' ') || line.startsWith('\t')
      if (!folded) dropping = line.toLowerCase().startsWith(lower)
      if (!dropping) kept.push(line)
    }
    return Buffer.from(kept.join('\n'), 'latin1')
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (head === null) return controller.enqueue(chunk)
        head = Buffer.concat([head, chunk])
        const ends = [head.indexOf('\n\r\n'), head.indexOf('\n\n')].filter((i) => i >= 0)
        const end = ends.length ? Math.min(...ends) : -1
        if (end < 0 && head.length < max) return
        controller.enqueue(end < 0 ? head : Buffer.concat([strip(head.subarray(0, end + 1)), head.subarray(end + 1)]))
        head = null
      },
      flush(controller) {
        if (head?.length) controller.enqueue(strip(head))
      },
    }),
  )
}
