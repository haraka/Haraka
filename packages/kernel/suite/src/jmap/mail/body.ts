import { TextDecoder } from 'node:util'
import type { Cancellable } from 'haraka/core'
import type { JmapBodyPart, MessageIndex, MimePart } from '@haraka/message-index'
import type { AccountStore } from '#store'

/** The MIME part a JMAP partId (the IMAP section; `1` for a single-part message) names. */
export function mimePart(root: MimePart, partId: string): MimePart | null {
  if (partId === '1' && root.children.length === 0 && !root.message) return root
  const walk = (p: MimePart): MimePart | null => {
    if (p.section === partId) return p
    for (const c of [...p.children, ...(p.message ? [p.message] : [])]) {
      const found = walk(c)
      if (found) return found
    }
    return null
  }
  return walk(root)
}

export function jmapParts(root: JmapBodyPart): Map<string, JmapBodyPart> {
  const out = new Map<string, JmapBodyPart>()
  const walk = (p: JmapBodyPart) => {
    if (p.partId !== null) out.set(p.partId, p)
    for (const c of p.subParts ?? []) walk(c)
  }
  walk(root)
  return out
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk)
  return Buffer.concat(chunks)
}

/** Octets `start` to `end` of a stream, copied; the stream is cancelled once `end` is reached. */
export async function readRange(stream: ReadableStream<Uint8Array>, start: number, end: number): Promise<Buffer> {
  const kept: Uint8Array[] = []
  let at = 0
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    if (end - at > 0 && chunk.length > start - at) kept.push(chunk.subarray(Math.max(start - at, 0), end - at))
    at += chunk.length
    if (at >= end) break
  }
  return Buffer.concat(kept)
}

/** Transfer-decoded bytes of one part. */
export async function partBytes(
  store: AccountStore,
  index: MessageIndex,
  part: MimePart,
  signal?: Cancellable,
  limit: number | null = null,
): Promise<Buffer> {
  const stream = await store.openPart(
    { blob: index.blob, start: part.body.start, end: part.body.end, decode: true, encoding: part.transferEncoding },
    signal,
  )
  return limit === null ? readAll(stream) : readRange(stream, 0, limit)
}

export interface BodyValue {
  readonly value: string
  readonly isEncodingProblem: boolean
  readonly isTruncated: boolean
}

const strictDecode = (label: string, bytes: Uint8Array, stream: boolean): string | null => {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes, { stream })
  } catch {
    return null
  }
}

/** Cuts a string to at most `max` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text)
  if (bytes.length <= max) return { text, truncated: false }
  let end = max
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

const isLabel = (label: string) => {
  try {
    new TextDecoder(label)
    return true
  } catch {
    return false
  }
}

/**
 * RFC 8621 §4.1.4 EmailBodyValue: decoded to text; undecodable bytes become U+FFFD and flag the problem, as does an
 * unknown charset (read as UTF-8). 8-bit text declared or defaulted (RFC 2045 §5.2) as US-ASCII is read as UTF-8
 * when it is valid UTF-8 (RFC 6532), else as windows-1252 with the problem flagged. `complete` false: `bytes` is a
 * prefix of the part, so a character it cuts is not a problem and the value is truncated.
 */
export function bodyValue(bytes: Uint8Array, charset: string | null, max: number | null, complete = true): BodyValue {
  const stream = !complete
  let label = (charset ?? 'us-ascii').trim().toLowerCase()
  let problem = false
  if (label === 'us-ascii' || label === 'ascii') {
    label = strictDecode('utf-8', bytes, stream) === null ? 'windows-1252' : 'utf-8'
    problem = label !== 'utf-8'
  } else if (!isLabel(label)) {
    label = 'utf-8'
    problem = true
  }
  const strict = strictDecode(label, bytes, stream)
  // RFC 8621 §4.1.4: CRLF becomes LF in a body value
  const value = (strict ?? new TextDecoder(label).decode(bytes, { stream })).replace(/\r\n/g, '\n')
  const cut = max ? truncateUtf8(value, max) : { text: value, truncated: false }
  return { value: cut.text, isEncodingProblem: problem || strict === null, isTruncated: cut.truncated || !complete }
}

/**
 * Decoded octets of a part that always cover `max` UTF-8 octets of its body value: the densest case is UTF-16, where
 * a CRLF (4 octets) becomes one LF.
 */
export const bodyValueOctets = (max: number) => max * 4 + 4

/** Content-Transfer-Encoding decoding for bytes already in memory (Email/parse). */
export function decodeTransfer(bytes: Uint8Array, encoding: string): Uint8Array {
  const enc = encoding.toLowerCase()
  if (enc === 'base64') return new Uint8Array(Buffer.from(Buffer.from(bytes).toString('latin1'), 'base64'))
  if (enc !== 'quoted-printable') return bytes
  const text = Buffer.from(bytes)
    .toString('latin1')
    // RFC 2045 §6.7 (3): trailing whitespace on a line is transport padding
    .replace(/(?<![ \t])[ \t]+(?=\r?\n|$)/g, '')
    .replace(/=\r?\n/g, '')
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    const hex = text[i] === '=' ? text.slice(i + 1, i + 3) : ''
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out.push(Number.parseInt(hex, 16))
      i += 2
    } else out.push(text.charCodeAt(i) & 0xff)
  }
  return Uint8Array.from(out)
}
