import type { FilesHarness } from './kit.ts'
import { createPostgresDriver } from '@haraka/postgres/store'
import { dropSchema, freshSchema } from '../store/postgres.ts'

/** store-postgres, one fresh schema per instance in the server `url()` names. */
export function postgresFilesHarness(url: () => Promise<string>): FilesHarness {
  return {
    name: 'postgres',
    durable: true,
    async open(opts) {
      const connectionString = await url()
      const schema = freshSchema()
      const make = () =>
        createPostgresDriver({
          connectionString,
          schema,
          now: opts.now,
          ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
        })
      let driver = make()
      await driver.migrate()
      return {
        get driver() {
          return driver.files
        },
        async restart() {
          await driver.close()
          driver = make()
          return driver.files
        },
        async destroy() {
          await driver.close()
          await dropSchema(connectionString, schema)
        },
      }
    },
  }
}
