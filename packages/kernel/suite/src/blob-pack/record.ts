import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { crc32 } from 'node:zlib'

/**
 * A segment is a sequence of records: a 52-byte header, then the blob's bytes.
 *
 * | offset | bytes | field                                   |
 * | ------ | ----- | --------------------------------------- |
 * | 0      | 4     | magic `HBP1`                            |
 * | 4      | 4     | flags: bit 0 = written by compaction    |
 * | 8      | 8     | payload length, little-endian           |
 * | 16     | 32    | sha256 of the payload (the blob id)     |
 * | 48     | 4     | crc32 of bytes 0–47                     |
 *
 * The header CRC vouches for the length, so a scan can step over a record whose payload is damaged; the payload is
 * checked against the id.
 */
export const HEADER_BYTES = 52
const MAGIC = 0x31504248
/** A compaction copy: indexed only by the move that wrote it, never as a new blob (see `scanRecords`). */
export const MOVED = 1

export function encodeHeader(id: Buffer, length: number, flags = 0): Buffer {
  const h = Buffer.alloc(HEADER_BYTES)
  h.writeUInt32LE(MAGIC, 0)
  h.writeUInt32LE(flags, 4)
  h.writeBigUInt64LE(BigInt(length), 8)
  id.copy(h, 16)
  h.writeUInt32LE(crc32(h.subarray(0, 48)), 48)
  return h
}

export function decodeHeader(
  h: Uint8Array,
): { readonly id: Buffer; readonly length: number; readonly flags: number } | null {
  const b = Buffer.from(h.buffer, h.byteOffset, h.byteLength)
  if (b.length < HEADER_BYTES || b.readUInt32LE(0) !== MAGIC) return null
  if (b.readUInt32LE(48) !== crc32(b.subarray(0, 48))) return null
  const length = b.readBigUInt64LE(8)
  if (length > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return { id: Buffer.from(b.subarray(16, 48)), length: Number(length), flags: b.readUInt32LE(4) }
}

const READ_CHUNK = 1 << 20

export async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  let got = 0
  while (got < length) {
    const { bytesRead } = await handle.read(buf, got, length - got, position + got)
    if (bytesRead === 0) break
    got += bytesRead
  }
  return got === length ? buf : buf.subarray(0, got)
}

/** sha256 of `length` bytes at `position`, or null when the file ends first. */
export async function hashAt(handle: FileHandle, position: number, length: number): Promise<Buffer | null> {
  const hash = createHash('sha256')
  for (let done = 0; done < length; ) {
    const chunk = await readAt(handle, position + done, Math.min(READ_CHUNK, length - done))
    if (chunk.length === 0) return null
    hash.update(chunk)
    done += chunk.length
  }
  return hash.digest()
}

export interface ScannedRecord {
  readonly offset: number
  readonly id: Buffer
  readonly length: number
  /** The payload hashes to the id. */
  readonly intact: boolean
  /**
   * A compaction copy. Found past a segment's indexed end, its move never committed: the row still points at the
   * original (which compaction keeps until the move commits durably) or the blob was deleted meanwhile.
   */
  readonly moved: boolean
}

/**
 * Records from `from` up to `to`. Stops at the first unreadable header or at a record that runs past `to` (a torn
 * tail); a record with an intact header but damaged payload is reported and stepped over.
 */
export async function* scanRecords(handle: FileHandle, from: number, to: number): AsyncGenerator<ScannedRecord> {
  let pos = from
  while (pos + HEADER_BYTES <= to) {
    const header = decodeHeader(await readAt(handle, pos, HEADER_BYTES))
    if (!header) return
    const end = pos + HEADER_BYTES + header.length
    if (end > to) return
    const digest = await hashAt(handle, pos + HEADER_BYTES, header.length)
    yield {
      offset: pos,
      id: header.id,
      length: header.length,
      intact: digest?.equals(header.id) === true,
      moved: (header.flags & MOVED) !== 0,
    }
    pos = end
  }
}
