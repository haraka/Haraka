import type { BlobId } from '../src/index.ts'
import { indexBuilder } from '../src/builder.ts'
import type { MessageIndex, MimeLimits } from '../src/index.ts'
import { type BodySink, MimeParser, type Node } from '../src/parser.ts'

export const bytes = (s: string) => Buffer.from(s, 'latin1')

/** parses `text` pushed in pieces of `step` octets (all at once by default) */
export function parse(text: string, step = 0, limits?: MimeLimits, sink?: BodySink): Node {
  const p = new MimeParser(limits, sink)
  const b = bytes(text)
  if (!step) p.push(b)
  else for (let i = 0; i < b.length; i += step) p.push(b.subarray(i, i + step))
  return p.end()
}

export const slice = (text: string, r: { start: number; end: number }) =>
  bytes(text).subarray(r.start, r.end).toString('latin1')

export function index(text: string | Buffer, limits?: Partial<MimeLimits>, internalDate = 0): MessageIndex {
  const b = indexBuilder(limits)
  b.push(typeof text === 'string' ? bytes(text) : text)
  return b.end({ blob: 'b1' as BlobId, internalDate })
}
