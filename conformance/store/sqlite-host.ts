import path from 'node:path'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import type { HostModule } from './crash-kit.ts'

/** store-sqlite in-process with blob-fs: `<dataRef>/meta`, `<dataRef>/blobs`. */
export const openParts: HostModule['openParts'] = async (dataRef) => {
  const driver = createSqliteDriver({ dir: path.join(dataRef, 'meta') })
  const blobs = await createFsBlobStore({ dir: path.join(dataRef, 'blobs') })
  return {
    driver,
    blobs,
    async close() {
      await driver.close()
      await blobs.close()
    },
  }
}
