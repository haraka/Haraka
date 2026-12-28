const BLOCK = 512
const enc = new TextEncoder()

/** One file of an archive. A name is a `/`-separated key relative to the archive's root. */
export interface TarFile {
  readonly name: string
  readonly bytes: Uint8Array
}

const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, '0')

/** A ustar header; a name past 100 bytes is cut here and carried in full by the pax record before it. */
function header(name: string, size: number, mtime: number, type: '0' | 'x'): Uint8Array {
  const h = new Uint8Array(BLOCK)
  const put = (at: number, text: string) => h.set(enc.encode(text), at)
  put(0, name.slice(0, 100))
  put(100, `${octal(0o644, 8)}\0`)
  put(108, `${octal(0, 8)}\0`)
  put(116, `${octal(0, 8)}\0`)
  put(124, `${octal(size, 12)}\0`)
  put(136, `${octal(mtime, 12)}\0`)
  put(148, '        ')
  put(156, type)
  put(257, 'ustar\x0000')
  put(
    148,
    `${octal(
      h.reduce((sum, b) => sum + b, 0),
      7,
    )}\0`,
  )
  return h
}

const padding = (size: number) => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK)

/** A pax extended header (POSIX.1-2001) holding the `path` of the entry after it. */
function paxPath(path: string, mtime: number): Uint8Array[] {
  const body = ` path=${path}\n`
  const bodyLength = enc.encode(body).length
  let length = bodyLength + 1
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength
  const record = enc.encode(`${length}${body}`)
  return [header('PaxHeader', record.length, mtime, 'x'), record, padding(record.length)]
}

/** The tar blocks of one file. */
export function tarEntry({ name, bytes }: TarFile, mtime: number): Uint8Array[] {
  const long = enc.encode(name).length > 100 ? paxPath(name, mtime) : []
  return [...long, header(name, bytes.length, mtime, '0'), bytes, padding(bytes.length)]
}

/**
 * A tar stream of `files`, read one at a time: an export of many gigabytes is never in memory at once. A failure
 * while reading errors the stream, so the client sees a truncated archive and not a complete one.
 */
export function tarStream(files: AsyncIterable<TarFile>, mtime: number): ReadableStream<Uint8Array> {
  const it = files[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await it.next()
      if (next.done) {
        controller.enqueue(new Uint8Array(2 * BLOCK))
        controller.close()
        return
      }
      for (const part of tarEntry(next.value, Math.floor(mtime / 1000))) controller.enqueue(part)
    },
    async cancel() {
      await it.return?.()
    },
  })
}
