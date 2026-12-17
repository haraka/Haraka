import type { MimePart, MimeTree } from '@haraka/message-index'
import type { Transaction, V3BodyFilter } from '#v3/transaction'
import { crlf, type PartFilter } from '../smtp/body-filter.ts'
import { Headers } from '../smtp/headers.ts'
import { LegacyHeader } from './compat.ts'

const LF = 0x0a
const CR = 0x0d

async function partHeader(tree: MimeTree, part: MimePart): Promise<LegacyHeader> {
  const chunks: Uint8Array[] = []
  for await (const c of tree.raw(part.header)) chunks.push(c)
  const headers = Headers.parse(Buffer.concat(chunks))
  return new LegacyHeader(() => headers)
}

/** v3's Body saw lines with LF ends. */
function lfEnds(bytes: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(bytes.length)
  let n = 0
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== CR || bytes[i + 1] !== LF) out[n++] = bytes[i] as number
  return out.subarray(0, n)
}

/**
 * A legacy transaction's banner and `add_body_filter`s as the step for one part (`filterBody`); null when none
 * applies. The filters get what haraka-email-message's Body gave them (Body parse_end): the part's Content-Type value,
 * its charset (`UTF-8` when unset) and the decoded bytes with LF line ends, a part inside a multipart with the line
 * break its boundary owns; their result is written back as Body wrote it.
 */
export function v3PartFilter(txn: Transaction) {
  if (!txn.banner && txn.body_filters.length === 0) return null
  return async (part: MimePart, tree: MimeTree): Promise<PartFilter | null> => {
    const header = part.section === '' ? (txn.header as LegacyHeader) : await partHeader(tree, part)
    const ct = header.get_decoded('content-type') || 'text/plain'
    const filters: V3BodyFilter[] = txn.body_filters_for(ct)
    if (filters.length === 0) return null
    const cd = header.get_decoded('content-disposition') || ''
    const enc = /\bcharset\s*=\s*(?:"|3D|')?([\w_-]*)(?:"|3D|')?/.exec(ct)?.[1]?.trim() || 'UTF-8'
    const cte = part.transferEncoding
    const inMultipart = part.section !== ''
    return async (bytes) => {
      if (cte === 'base64') return run(filters, ct, enc, Buffer.from(bytes), cd) ?? bytes
      const given = lfEnds(bytes)
      let buf = run(filters, ct, enc, inMultipart ? Buffer.concat([given, Buffer.from('\n')]) : given, cd)
      if (buf === null) return bytes
      // Body wrote a 7bit or 8bit part's bytes right before its boundary line, a quoted-printable one and a line break
      if (inMultipart && cte !== 'quoted-printable' && buf.at(-1) === LF) buf = buf.subarray(0, -1)
      return crlf(buf)
    }
  }
}

/** Body parse_end's loop; null when the filters left the bytes as given. */
function run(filters: readonly V3BodyFilter[], ct: string, enc: string, given: Buffer, cd: string): Buffer | null {
  let buf = given
  for (const f of filters) {
    const out = f(ct, enc, buf, cd)
    if (out !== undefined && out !== null) buf = Buffer.isBuffer(out) ? out : Buffer.from(String(out))
  }
  return buf.equals(given) ? null : buf
}
