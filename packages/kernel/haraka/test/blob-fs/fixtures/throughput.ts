import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createFsBlobStore } from '../../../src/blob-fs/index.ts'

/**
 * New-blob commits per second with N concurrent writers (10 KB each, like a typical message):
 * `node packages/kernel/haraka/test/blob-fs/fixtures/throughput.ts [dir] [seconds]`. Set UV_THREADPOOL_SIZE to try more fs threads.
 */
if (import.meta.main) {
  const base = process.argv[2] ?? os.tmpdir()
  const seconds = Number(process.argv[3] ?? 3)
  for (const writers of [1, 8, 32, 128]) {
    const dir = await fs.mkdtemp(path.join(base, 'blob-fs-throughput-'))
    const store = await createFsBlobStore({ dir })
    const end = performance.now() + seconds * 1000
    let commits = 0
    await Promise.all(
      Array.from({ length: writers }, async () => {
        while (performance.now() < end) {
          const writer = store.writer()
          await writer.write(randomBytes(10_000))
          await writer.commit()
          commits++
        }
      }),
    )
    process.stdout.write(`${JSON.stringify({ writers, perSecond: Math.round(commits / seconds) })}\n`)
    await fs.rm(dir, { recursive: true, force: true })
  }
}
