import { createFsBlobStore } from '@haraka/blob-fs'
import { createPostgresDriver } from '@haraka/store-postgres'
import type { HostModule } from './crash-kit.ts'

/** The crash kit's store-postgres host: `dataRef` is JSON `{ url, schema, blobDir }`. */
export const openParts: HostModule['openParts'] = async (dataRef) => {
  const ref = JSON.parse(dataRef) as { url: string; schema: string; blobDir: string }
  const driver = createPostgresDriver({ connectionString: ref.url, schema: ref.schema })
  await driver.migrate()
  const blobs = await createFsBlobStore({ dir: ref.blobDir })
  return {
    driver,
    blobs,
    async close() {
      await driver.close()
      await blobs.close()
    },
  }
}
