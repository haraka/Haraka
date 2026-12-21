import { after } from 'node:test'
import { filesViewTests } from '../../../../../conformance/sharing/files-kit.ts'
import { postgresSharingHarness } from '../../../../../conformance/sharing/postgres.ts'
import { withFiles } from '../../../../../conformance/store/files-sharing.ts'
import { lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

filesViewTests(withFiles(postgresSharingHarness(server.url)))
