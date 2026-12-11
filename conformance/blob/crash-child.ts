import { createHash, randomBytes, randomInt } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BlobId } from 'haraka/core'
import type { BlobStore } from 'haraka-suite/store'

/** A module the crash child imports: `openBlobs(dir)` opens the store under test. */
export interface BlobHostModule {
  openBlobs(dir: string): Promise<BlobStore>
}

export type ChildReport =
  | { readonly acked: BlobId; readonly size: number }
  | { readonly deleting: BlobId }
  | { readonly deleted: BlobId }
  | { readonly torn: BlobId; readonly detail: string }

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

/**
 * `writer`: loops that commit new blobs (some spooled, some duplicates), read earlier ones back, and delete some;
 * each step is reported only after it resolved. `sweeper`: sweeps and compacts in a loop, deleting nothing (every id
 * counts as referenced), so the kill also lands mid-compaction.
 */
export async function runChild(module: string, dir: string, role: 'writer' | 'sweeper'): Promise<void> {
  const mod = (await import(pathToFileURL(path.resolve(module)).href)) as BlobHostModule
  const store = await mod.openBlobs(dir)
  const send = (m: ChildReport | { ready: true }) => new Promise<void>((resolve) => process.send?.(m, () => resolve()))
  await send({ ready: true })
  if (role === 'sweeper') {
    const compact = (store as { compact?: () => Promise<unknown> }).compact
    for (;;) {
      await store.sweep(() => true, { graceMs: 0 })
      await compact?.call(store)
    }
  }
  const mine: { id: BlobId; bytes: Buffer }[] = []
  const busy = new Set<BlobId>()
  const loop = async () => {
    for (;;) {
      const roll = randomInt(0, 10)
      const idle = mine.filter((m) => !busy.has(m.id))
      if (roll === 0 && idle.length > 4) {
        const { id } = idle[randomInt(0, idle.length)] as { id: BlobId }
        mine.splice(
          mine.findIndex((m) => m.id === id),
          1,
        )
        await send({ deleting: id })
        await store.delete(id)
        await send({ deleted: id })
        continue
      }
      if (roll === 1 && mine.length) {
        const { id, bytes } = mine[randomInt(0, mine.length)] as { id: BlobId; bytes: Buffer }
        const got = await readAll(await store.get(id)).catch((err: Error) => Buffer.from(`error ${err.message}`))
        if (!got.equals(bytes)) await send({ torn: id, detail: `read ${got.length} bytes, want ${bytes.length}` })
        continue
      }
      const original =
        roll === 2 && idle.length ? (idle[randomInt(0, idle.length)] as { id: BlobId; bytes: Buffer }) : null
      if (original) busy.add(original.id)
      const dup = original?.bytes ?? null
      const bytes = dup ?? randomBytes(randomInt(1, roll === 3 ? 640 * 1024 : 32 * 1024))
      const w = store.writer()
      for (let off = 0; off < bytes.length; off += 64 * 1024) await w.write(bytes.subarray(off, off + 64 * 1024))
      const { id, size } = await w.commit()
      if (original) busy.delete(original.id)
      if (id !== createHash('sha256').update(bytes).digest('hex'))
        await send({ torn: id, detail: 'commit returned the wrong id' })
      if (!dup) mine.push({ id, bytes })
      await send({ acked: id, size })
    }
  }
  await Promise.all([loop(), loop(), loop(), loop()])
}

if (import.meta.main)
  await runChild(process.argv[2] as string, process.argv[3] as string, process.argv[4] as 'writer' | 'sweeper')
