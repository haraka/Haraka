import { after } from 'node:test'
import { filesTests } from '../../../../../conformance/files/kit.ts'
import { postgresFilesHarness } from '../../../../../conformance/files/postgres-service.ts'
import { lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

filesTests(postgresFilesHarness(server.url))
