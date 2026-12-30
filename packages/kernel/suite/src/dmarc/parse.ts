import { crc32, gunzipSync, inflateRawSync } from 'node:zlib'
import { decodeWords, type MimePart, messageIndexer } from '@haraka/message-index'
import { type ParsedReport, parseReportXml, type ParseFailureReason, ReportFailure } from './report-xml.ts'

export type { ParseFailureReason } from './report-xml.ts'

/** The largest attachment as sent, and the largest it may expand to. */
export const MAX_COMPRESSED = 5 * 1024 * 1024
export const MAX_DECOMPRESSED = 50 * 1024 * 1024
/** Reports compress about 20:1: expansion beyond this multiple of the compressed size is a bomb, stopped before the absolute cap. */
const MAX_RATIO = 200
const RATIO_FLOOR = 64 * 1024

export type ParseResult =
  | ({ readonly ok: true } & ParsedReport)
  | { readonly ok: false; readonly reason: ParseFailureReason; readonly detail: string }

type Kind = 'gzip' | 'zip' | 'xml'

const fail = (reason: ParseFailureReason, detail: string): never => {
  throw new ReportFailure(reason, detail)
}

/** The part's name, from the Content-Disposition `filename` or the Content-Type `name`. */
const nameOf = (part: MimePart): string =>
  (part.disposition?.params.filename ?? part.contentType.params.name ?? '').toLowerCase()

/**
 * What the part says it is, in dmarcagg.py's order: an `application` part by its subtype (`gzip`, `zip`), then by the
 * extension of its file name. `x-gzip`/`x-zip` are subtypes it would have found by name; here without one too.
 */
function declaredKind(part: MimePart): Kind | null {
  const { type, subtype } = part.contentType
  if (type !== 'application') return null
  if (subtype === 'gzip' || subtype === 'x-gzip') return 'gzip'
  if (subtype === 'zip' || subtype === 'x-zip-compressed' || subtype === 'x-zip') return 'zip'
  const name = nameOf(part)
  if (name.endsWith('.gz')) return 'gzip'
  if (name.endsWith('.zip')) return 'zip'
  return null
}

/** An uncompressed report, the fallback when no part is a gzip or zip. */
const isXml = (part: MimePart): boolean => {
  const { type, subtype } = part.contentType
  return ((type === 'application' || type === 'text') && subtype === 'xml') || nameOf(part).endsWith('.xml')
}

/** The parts that are not multipart, depth first, embedded messages included (Python's `Message.walk`). */
function* leaves(part: MimePart): Generator<MimePart> {
  if (part.children.length === 0 && !part.message) yield part
  for (const child of part.children) yield* leaves(child)
  if (part.message) yield* leaves(part.message)
}

/** The Subject, unfolded and with encoded words decoded; '' when there is none. */
function subjectOf(raw: Uint8Array, part: MimePart): string {
  const header = Buffer.from(raw.subarray(part.header.start, part.header.end))
    .toString('latin1')
    .replace(/\r?\n[ \t]+/g, ' ')
  for (const line of header.split(/\r?\n/))
    if (line.slice(0, 8).toLowerCase() === 'subject:') return decodeWords(line.slice(8).trim())
  return ''
}

const reportIdOf = (subject: string): string | null => /report-id:\s*<?([^\s<>]{1,255})/i.exec(subject)?.[1] ?? null

async function readCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > cap) return fail('too-large', `attachment is over ${cap} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The expansion cap for `compressed` bytes: the absolute cap, or the ratio, whichever is smaller. */
const expansionLimit = (compressed: number): number =>
  Math.min(MAX_DECOMPRESSED, Math.max(RATIO_FLOOR, compressed * MAX_RATIO))

const tooLarge = (err: unknown): boolean => (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'

function gunzip(data: Uint8Array): Uint8Array {
  try {
    return gunzipSync(data, { maxOutputLength: expansionLimit(data.byteLength) })
  } catch (err) {
    if (tooLarge(err)) return fail('too-large', 'the attachment expands past the limit')
    return fail('bad-gzip', (err as Error).message)
  }
}

const u16 = (b: Buffer, at: number) => b.readUInt16LE(at)
const u32 = (b: Buffer, at: number) => b.readUInt32LE(at)

/**
 * The first entry of a zip, found through the central directory (APPNOTE 4.3.16), as `ZipFile.infolist()[0]`. Encryption,
 * Zip64 and methods other than stored and deflate are refused; the CRC and the declared size must hold.
 */
function unzip(data: Uint8Array): Uint8Array {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const limit = expansionLimit(b.length)
  let eocd = -1
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (u32(b, i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return fail('bad-zip', 'no end of central directory')
  if (u16(b, eocd + 10) === 0) return fail('bad-zip', 'no entries')
  const cd = u32(b, eocd + 16)
  if (cd + 46 > b.length || u32(b, cd) !== 0x02014b50) return fail('bad-zip', 'bad central directory')
  const flags = u16(b, cd + 8)
  const method = u16(b, cd + 10)
  const crc = u32(b, cd + 16)
  const compressed = u32(b, cd + 20)
  const size = u32(b, cd + 24)
  const local = u32(b, cd + 42)
  if (flags & 1) return fail('bad-zip', 'encrypted entry')
  if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff)
    return fail('bad-zip', 'Zip64 is not supported')
  if (size > limit) return fail('too-large', `the entry expands to ${size} bytes`)
  if (local + 30 > b.length || u32(b, local) !== 0x04034b50) return fail('bad-zip', 'bad local header')
  const start = local + 30 + u16(b, local + 26) + u16(b, local + 28)
  if (start + compressed > b.length) return fail('bad-zip', 'the entry is cut short')
  const body = b.subarray(start, start + compressed)
  let out: Uint8Array
  try {
    if (method === 0) out = body
    else if (method === 8) out = inflateRawSync(body, { maxOutputLength: limit })
    else return fail('bad-zip', `compression method ${method}`)
  } catch (err) {
    if (err instanceof ReportFailure) throw err
    if (tooLarge(err)) return fail('too-large', 'the entry expands past the limit')
    return fail('bad-zip', (err as Error).message)
  }
  if (out.byteLength !== size || crc32(out) !== crc) return fail('bad-zip', 'the entry does not match its header')
  return out
}

function xmlOf(data: Uint8Array, kind: Kind): Uint8Array {
  if (kind === 'gzip') return gunzip(data)
  if (kind === 'zip') return unzip(data)
  return data
}

/**
 * The aggregate report in a mail (RFC 7489 §7.2), found as dmarcagg.py finds it, and else a bare XML part: expanded within
 * fixed caps and read as a DMARC `feedback` document. `not-a-report` means nothing in the mail looks like one; any other failure is a
 * report that could not be read.
 */
export async function parseDmarcReportMail(raw: Uint8Array): Promise<ParseResult> {
  try {
    const tree = await messageIndexer.tree(
      (range) =>
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(raw.subarray(range.start, range.end))
            c.close()
          },
        }),
      raw.byteLength,
    )
    const subjectId = reportIdOf(subjectOf(raw, tree.root))
    let found: { part: MimePart; kind: Kind } | null = null
    for (const part of leaves(tree.root)) {
      const kind = declaredKind(part)
      if (kind) {
        found = { part, kind }
        break
      }
    }
    const bare = [...leaves(tree.root)].find(isXml)
    if (!found && bare) found = { part: bare, kind: 'xml' }
    if (!found)
      return subjectId
        ? failed('no-attachment', 'no gzip, zip or XML attachment')
        : failed('not-a-report', 'no report attachment')
    const cap = found.kind === 'xml' ? MAX_DECOMPRESSED : MAX_COMPRESSED
    // base64 adds a third; the decoded size is checked as it is read
    if (found.part.size > Math.ceil((cap * 4) / 3) + 4096) return failed('too-large', 'attachment is over the limit')
    const data = await readCapped(tree.decoded(found.part), cap)
    const parsed = parseReportXml(xmlOf(data, found.kind), { fallbackReportId: subjectId })
    return { ok: true, ...parsed }
  } catch (err) {
    if (err instanceof ReportFailure) return failed(err.reason, err.message)
    throw err
  }
}

const failed = (reason: ParseFailureReason, detail: string): ParseResult => ({ ok: false, reason, detail })
