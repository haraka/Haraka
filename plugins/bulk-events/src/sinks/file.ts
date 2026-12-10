import { createReadStream, createWriteStream } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import type { EventBatch, EventSink } from '@haraka/core'

export interface FileSinkOptions {
  readonly name: string
  readonly path: string
  /** The file is renamed to `<path>.<epoch ms>` and a new one started once it would pass this size; 0 never. */
  readonly rotateBytes: number
  /** The rotated file is compressed to `<path>.<epoch ms>.gz`. */
  readonly gzip?: boolean
  readonly now?: () => number
}

/** `file` → `file.gz`, fsynced before the original goes; a crash on the way leaves the original. */
async function gzipFile(file: string): Promise<void> {
  const tmp = `${file}.gz.tmp`
  await pipeline(createReadStream(file), createGzip(), createWriteStream(tmp, { flush: true }))
  await fsp.rename(tmp, `${file}.gz`)
  await fsp.rm(file)
}

/** Appends each batch to an NDJSON file and fsyncs it before acknowledging (for Vector, Fluent Bit, `tail -F`). */
export function fileSink(o: FileSinkOptions): EventSink {
  const now = o.now ?? Date.now
  let fh: fsp.FileHandle | null = null
  let size = 0
  const open = async () => {
    await fsp.mkdir(path.dirname(o.path), { recursive: true })
    fh = await fsp.open(o.path, 'a')
    size = (await fh.stat()).size
    return fh
  }
  return {
    name: o.name,
    async send(batch: EventBatch) {
      const bytes = Buffer.from(batch.ndjson)
      let file = fh ?? (await open())
      if (o.rotateBytes > 0 && size > 0 && size + bytes.length > o.rotateBytes) {
        await file.close()
        fh = null
        const rotated = `${o.path}.${now()}`
        await fsp.rename(o.path, rotated)
        file = await open()
        if (o.gzip) await gzipFile(rotated)
      }
      await file.appendFile(bytes)
      await file.sync()
      size += bytes.length
    },
    async close() {
      await fh?.close()
      fh = null
    },
  }
}
