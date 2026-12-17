import type { MimePart, MimeTree } from '@haraka/message-index'
import { encode, wrap } from 'libqp'
import type { MessageBody } from './body.ts'
import type { BodyPartInfo } from './hooks.ts'

const CR = 0x0d
const LF = 0x0a
const CRLF = Buffer.from('\r\n')

/** Every filter step for one part, in order: the new decoded bytes, or the same ones. */
export type PartFilter = (bytes: Uint8Array) => Promise<Uint8Array>

export interface BodyFilterRun {
  /** The filter for a part; null leaves the part undecoded. */
  filters(info: BodyPartInfo, part: MimePart, tree: MimeTree): PartFilter | null | Promise<PartFilter | null>
  /** The largest rewritten message (smtp.ini `max_message_bytes`); 0: no limit. */
  readonly maxBytes: number
  readonly signal?: AbortSignal
}

/** `too-large`, `no-room`: the rewrite was over `maxBytes`, or could not be stored; the message stays as received. */
export type FilterOutcome = 'unchanged' | 'rewritten' | 'too-large' | 'no-room'

export const partInfo = (part: MimePart): BodyPartInfo => ({
  contentType: `${part.contentType.type}/${part.contentType.subtype}`,
  charset: part.contentType.params.charset ?? null,
  transferEncoding: part.transferEncoding,
  disposition: part.disposition?.type ?? null,
  part: part.section,
})

/** The parts v3 (haraka-email-message Body) filtered: text/* and message/*, attachments not; a part the parser could not read cleanly is copied as received. */
function* bodyParts(part: MimePart): Generator<MimePart> {
  const { type } = part.contentType
  if (type === 'multipart') {
    for (const child of part.children) yield* bodyParts(child)
    return
  }
  if ((type === 'text' || type === 'message') && part.disposition?.type !== 'attachment' && part.problems.length === 0)
    yield part
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

/** Bare LFs and CRs become CRLF: the stored message has CRLF line ends (RFC 5322 §2.3). */
export function crlf(bytes: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(bytes.length * 2)
  let n = 0
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number
    if (b === LF && (i === 0 || bytes[i - 1] !== CR)) out[n++] = CR
    out[n++] = b
    if (b === CR && bytes[i + 1] !== LF) out[n++] = LF
  }
  return out.subarray(0, n)
}

/** The part's new body in its own Content-Transfer-Encoding; base64 lines of 76, as v3. */
async function encodePart(bytes: Uint8Array, part: MimePart, tree: MimeTree): Promise<Buffer> {
  const cte = part.transferEncoding
  if (cte === 'binary') return Buffer.from(bytes)
  if (cte === 'quoted-printable') return Buffer.from(wrap(encode(crlf(bytes)), 76))
  if (cte !== 'base64') return crlf(bytes)
  const b64 = Buffer.from(bytes).toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76))
  // a part inside a multipart ends before the CRLF its boundary owns (RFC 2046 §5.1.1); one that ends the message keeps its own
  const { end } = part.body
  const tail = end - part.body.start >= 2 ? await collect(tree.raw({ start: end - 2, end })) : Buffer.alloc(0)
  return Buffer.from(`${lines.join('\r\n')}${tail.equals(CRLF) ? '\r\n' : ''}`)
}

/**
 * Runs the filters over each body part and rewrites the message when one changed a part: a changed part is
 * re-encoded, everything else is copied byte for byte from the received message. Only the parts a filter wants are
 * decoded, one at a time; the rewrite is stored as the body was (memory budget, then spool).
 */
export async function filterBody(body: MessageBody, run: BodyFilterRun): Promise<FilterOutcome> {
  const tree = await body.mime(run.signal)
  let next: MessageBody | null = null
  let copied = 0
  const copy = async (end: number) => {
    for await (const c of tree.raw({ start: copied, end }, run.signal)) if (!next?.push(c)) return false
    copied = end
    return true
  }
  try {
    for (const part of bodyParts(tree.root)) {
      const filter = await run.filters(partInfo(part), part, tree)
      if (filter === null) continue
      const bytes = await collect(tree.decoded(part, run.signal))
      const out = await filter(bytes)
      if (out === bytes || bytes.equals(out)) continue
      next ??= body.successor()
      if (!(await copy(part.body.start)) || !next.push(await encodePart(out, part, tree))) return 'no-room'
      copied = part.body.end
      if (run.maxBytes > 0 && next.size > run.maxBytes) return 'too-large'
    }
    if (next === null) return 'unchanged'
    if (!(await copy(body.size))) return 'no-room'
    if (run.maxBytes > 0 && next.size > run.maxBytes) return 'too-large'
    await next.end()
    if (next.failed !== null) return 'no-room'
    body.adopt(next)
    next = null
    return 'rewritten'
  } finally {
    await next?.dispose()
  }
}
