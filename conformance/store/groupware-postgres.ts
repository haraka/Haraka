import { createPostgresDriver, type PostgresDriver } from '@haraka/store-postgres'
import type { GroupwareHarness } from './groupware-kit.ts'
import { dropSchema, freshSchema } from './postgres.ts'

/** store-postgres, one fresh schema per instance in the server `url()` names. */
export function postgresGroupwareHarness(url: () => Promise<string>): GroupwareHarness {
  return {
    name: 'postgres',
    durable: true,
    async open(opts = {}) {
      const server = await url()
      const schema = freshSchema()
      const make = () =>
        createPostgresDriver({
          connectionString: server,
          schema,
          ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
        })
      let driver: PostgresDriver = make()
      await driver.migrate()
      return {
        get driver() {
          return driver.groupware
        },
        async restart() {
          await driver.close()
          driver = make()
          return driver.groupware
        },
        async destroy() {
          await driver.close()
          await dropSchema(server, schema)
        },
      }
    },
  }
}
