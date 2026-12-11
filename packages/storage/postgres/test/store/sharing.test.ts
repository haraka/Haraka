import { after } from 'node:test'
import { createPostgresDriver } from '#store'
import { shareIndexTests } from '../../../../../conformance/sharing/index-kit.ts'
import { sharingTests } from '../../../../../conformance/sharing/invariants-kit.ts'
import { matrixTests } from '../../../../../conformance/sharing/matrix-kit.ts'
import { postgresSharingHarness } from '../../../../../conformance/sharing/postgres.ts'
import { sharingRowsTests } from '../../../../../conformance/sharing/rows-kit.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

sharingRowsTests('postgres', async () => {
  const url = await server.url()
  const schema = freshSchema()
  const driver = createPostgresDriver({ connectionString: url, schema })
  await driver.migrate()
  return {
    groupware: driver.groupware,
    async destroy() {
      await driver.groupware.deleteAccount('alice' as never)
      await driver.close()
      await dropSchema(url, schema)
    },
  }
})

const harness = postgresSharingHarness(server.url)
shareIndexTests('postgres', async () => {
  const parts = await harness.open()
  return { index: parts.index, destroy: () => parts.destroy() }
})
sharingTests(harness)
matrixTests(harness)
