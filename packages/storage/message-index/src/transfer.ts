/** A streaming Content-Transfer-Encoding decoder (RFC 2045 §6). `bad` is set once invalid input was skipped. */
export interface TransferDecoder {
  push(bytes: Uint8Array): Uint8Array
  end(): Uint8Array
  readonly bad: boolean
}

const B64 = new Int16Array(256).fill(-1)
for (const [i, c] of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].entries())
  B64[c.charCodeAt(0)] = i

/** RFC 2045 §6.8: characters outside the alphabet are ignored; decoding stops at padding. */
export class Base64Decoder implements TransferDecoder {
  bad = false
  #acc = 0
  #bits = 0
  #done = false

  push(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(Math.ceil((bytes.length * 3) / 4) + 1)
    let n = 0
    for (const b of bytes) {
      const v = B64[b] as number
      if (v < 0) {
        if (b === 61) this.#done = true
        else if (b !== 13 && b !== 10 && b !== 32 && b !== 9) this.bad = true
        continue
      }
      if (this.#done) {
        this.bad = true
        this.#done = false
        this.#bits = 0
      }
      this.#acc = ((this.#acc << 6) | v) & 0xffffff
      this.#bits += 6
      if (this.#bits >= 8) {
        this.#bits -= 8
        out[n++] = (this.#acc >> this.#bits) & 0xff
      }
    }
    return out.subarray(0, n)
  }

  end(): Uint8Array {
    if (this.#bits >= 6) this.bad = true
    return new Uint8Array(0)
  }
}

const hex = (b: number) =>
  b >= 48 && b <= 57 ? b - 48 : b >= 65 && b <= 70 ? b - 55 : b >= 97 && b <= 102 ? b - 87 : -1

/** RFC 2045 §6.7: `=XX`, soft line breaks (`=` before CRLF, trailing whitespace allowed); a bad `=` is kept literally. */
export class QpDecoder implements TransferDecoder {
  bad = false
  #held: number[] = []

  push(bytes: Uint8Array): Uint8Array {
    const input = this.#held.length ? Uint8Array.from([...this.#held, ...bytes]) : bytes
    this.#held = []
    const out = new Uint8Array(input.length)
    let n = 0
    for (let i = 0; i < input.length; i++) {
      const b = input[i] as number
      if (b !== 61) {
        out[n++] = b
        continue
      }
      let j = i + 1
      while (j < input.length && (input[j] === 32 || input[j] === 9)) j++
      if (j >= input.length || (input[j] === 13 && j + 1 >= input.length)) {
        this.#held = [...input.subarray(i)]
        break
      }
      if (input[j] === 10 || (input[j] === 13 && input[j + 1] === 10)) {
        i = input[j] === 13 ? j + 1 : j
        continue
      }
      const h = hex(input[i + 1] as number)
      const l = hex((input[i + 2] ?? -1) as number)
      if (h >= 0 && l >= 0) {
        out[n++] = (h << 4) | l
        i += 2
      } else if (i + 2 >= input.length && h >= 0) {
        this.#held = [...input.subarray(i)]
        break
      } else {
        this.bad = true
        out[n++] = b
      }
    }
    return out.subarray(0, n)
  }

  end(): Uint8Array {
    const held = this.#held
    this.#held = []
    // `=` and whitespace at the very end is a soft break; `=X` is kept literally
    if (held.slice(1).every((b) => b === 32 || b === 9 || b === 13)) return new Uint8Array(0)
    this.bad = true
    return Uint8Array.from(held)
  }
}

export class IdentityDecoder implements TransferDecoder {
  readonly bad = false
  push(bytes: Uint8Array): Uint8Array {
    return bytes
  }
  end(): Uint8Array {
    return new Uint8Array(0)
  }
}

export function transferDecoder(encoding: string): TransferDecoder {
  if (encoding === 'base64') return new Base64Decoder()
  if (encoding === 'quoted-printable') return new QpDecoder()
  return new IdentityDecoder()
}
