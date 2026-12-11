import path from 'node:path'
import { createPackBlobStore } from '#suite/blob-pack/index'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import type { HostModule } from '../store/crash-kit.ts'

/** store-sqlite in-process with fullfsync (the WAL fsynced off the loop) and blob-pack: `<dataRef>/meta`, `/blobs`. */
export const openParts: HostModule['openParts'] = async (dataRef) => {
  const driver = createSqliteDriver({ dir: path.join(dataRef, 'meta'), fullfsync: true })
  const blobs = await createPackBlobStore({ dir: path.join(dataRef, 'blobs'), segmentBytes: 2 ** 20 })
  return {
    driver,
    blobs,
    async close() {
      await driver.close()
      await blobs.close()
    },
  }
}
