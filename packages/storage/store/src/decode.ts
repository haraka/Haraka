import type { Transformer, TransformStreamDefaultController } from 'node:stream/web'
import { StoreError } from './errors.ts'

const B64 = new Uint8Array(256).fill(255)
for (const [i, c] of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].entries())
  B64[c.charCodeAt(0)] = i

/** Lenient RFC 2045 §6.8 base64: characters outside the alphabet are skipped, decoding stops at `=`. */
function base64(): Transformer<Uint8Array, Uint8Array> {
  let bits = 0
  let n = 0
  let done = false
  return {
    transform(chunk, controller) {
      const out = new Uint8Array(Math.ceil((chunk.length * 3) / 4) + 1)
      let o = 0
      for (const c of chunk) {
        if (done) break
        if (c === 0x3d) {
          done = true
          break
        }
        const v = B64[c] as number
        if (v === 255) continue
        bits = (bits << 6) | v
        n += 6
        if (n >= 8) {
          n -= 8
          out[o++] = (bits >> n) & 0xff
          bits &= (1 << n) - 1
        }
      }
      if (o) controller.enqueue(out.subarray(0, o))
    },
  }
}

const hex = (c: number) =>
  c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1

/** RFC 2045 §6.7 quoted-printable: `=XX`, soft line breaks (`=` CRLF or LF); a malformed `=` is kept as is. */
function quotedPrintable(): Transformer<Uint8Array, Uint8Array> {
  let held = new Uint8Array(0)
  const run = (input: Uint8Array, final: boolean, controller: TransformStreamDefaultController<Uint8Array>) => {
    const out = new Uint8Array(input.length)
    let o = 0
    let i = 0
    for (; i < input.length; i++) {
      const c = input[i] as number
      if (c !== 0x3d) {
        out[o++] = c
        continue
      }
      if (!final && i + 2 >= input.length) break
      const a = input[i + 1]
      const b = input[i + 2]
      if (a === 0x0a) i += 1
      else if (a === 0x0d && b === 0x0a) i += 2
      else if (a !== undefined && b !== undefined && hex(a) >= 0 && hex(b) >= 0) {
        out[o++] = hex(a) * 16 + hex(b)
        i += 2
      } else out[o++] = c
    }
    held = input.slice(i)
    if (o) controller.enqueue(out.subarray(0, o))
  }
  return {
    transform(chunk, controller) {
      run(Buffer.concat([held, chunk]), false, controller)
    },
    flush(controller) {
      run(held, true, controller)
    },
  }
}

/** Removes a Content-Transfer-Encoding (BINARY[], RFC 3516). An unknown encoding is `STORE_CANNOT` ([UNKNOWN-CTE]). */
export function decodeStream(encoding: string, input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  switch (encoding.toLowerCase()) {
    case '7bit':
    case '8bit':
    case 'binary':
      return input
    case 'base64':
      return input.pipeThrough(new TransformStream(base64()))
    case 'quoted-printable':
      return input.pipeThrough(new TransformStream(quotedPrintable()))
    default:
      throw new StoreError('STORE_CANNOT', `unknown transfer encoding ${encoding}`)
  }
}
