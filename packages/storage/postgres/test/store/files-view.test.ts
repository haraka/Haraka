import { after } from 'node:test'
import { filesViewTests } from '../../../../../conformance/sharing/files-kit.ts'
import { postgresSharingHarness } from '../../../../../conformance/sharing/postgres.ts'
import { lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

filesViewTests(postgresSharingHarness(server.url))
