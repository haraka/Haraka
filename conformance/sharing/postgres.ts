import { createMemoryBlobStore } from 'haraka-suite/store'
import { createPostgresDriver } from '@haraka/postgres/store'
import { dropSchema, freshSchema } from '../store/postgres.ts'
import { filesOf, type SharingHarness } from './world.ts'

/** store-postgres with its groupware half and share index, one fresh schema per open. */
export function postgresSharingHarness(url: () => Promise<string>): SharingHarness {
  return {
    name: 'postgres',
    async open() {
      const server = await url()
      const schema = freshSchema()
      const driver = createPostgresDriver({ connectionString: server, schema })
      await driver.migrate()
      return {
        driver,
        blobs: createMemoryBlobStore(),
        groupware: driver.groupware,
        ...filesOf(driver),
        index: driver.shareIndex,
        async destroy() {
          await driver.close()
          await dropSchema(server, schema)
        },
      }
    },
  }
}
