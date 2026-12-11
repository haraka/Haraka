import { randomBytes, randomInt } from 'node:crypto'
import { createFsBlobStore } from '../../../src/blob-fs/index.ts'

/** Writes blobs in 4 loops until killed; reports each id to the parent after its commit resolved. */
if (import.meta.main) {
  const store = await createFsBlobStore({ dir: process.argv[2] as string })
  const send = (m: unknown) => new Promise<void>((resolve) => process.send?.(m, () => resolve()))
  await send({ ready: true })
  const loop = async () => {
    for (;;) {
      const writer = store.writer()
      for (let i = randomInt(0, 8); i > 0; i--) await writer.write(randomBytes(randomInt(1, 64 * 1024)))
      const { id, size } = await writer.commit()
      await send({ id, size })
    }
  }
  await Promise.all([loop(), loop(), loop(), loop()])
}
