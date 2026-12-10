import { after } from 'node:test'
import { createPostgresSearchIndex } from '@haraka/search-postgres'
import { searchIndexTests } from '../../../../conformance/search/kit.ts'
import { freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

searchIndexTests({
  name: 'postgres',
  create: async () => createPostgresSearchIndex({ connectionString: await server.url(), schema: freshSchema() }),
})
