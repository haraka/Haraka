import type { Cancellable } from '@haraka/core'
import { indexBuilder } from './builder.ts'
import type { MessageIndexer } from './index-schema.ts'
import type { ByteRange, MimePart, MimeTree } from './mime.ts'
import { MimeParser } from './parser.ts'
import { toMimePart } from './part.ts'
import { transferDecoder } from './transfer.ts'

type Read = (range: ByteRange, signal?: Cancellable) => ReadableStream<Uint8Array>

class LazyTree implements MimeTree {
  readonly root: MimePart
  readonly #read: Read

  constructor(root: MimePart, read: Read) {
    this.root = root
    this.#read = read
  }

  raw(range: ByteRange, signal?: Cancellable): ReadableStream<Uint8Array> {
    return this.#read(range, signal)
  }

  decoded(part: MimePart, signal?: Cancellable): ReadableStream<Uint8Array> {
    const decoder = transferDecoder(part.transferEncoding)
    return this.#read(part.body, signal).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, out) => out.enqueue(decoder.push(chunk)),
        flush: (out) => out.enqueue(decoder.end()),
      }),
    )
  }
}

/** The shared parser behind delivery/APPEND indexing and the MTA's lazy MIME (08 §5, 00 §3.2.3). */
export const messageIndexer: MessageIndexer = {
  builder: indexBuilder,
  async tree(read, size, signal) {
    const parser = new MimeParser()
    for await (const chunk of read({ start: 0, end: size }, signal)) {
      signal?.throwIfAborted()
      parser.push(chunk)
    }
    return new LazyTree(toMimePart(parser.end()), read)
  },
}
