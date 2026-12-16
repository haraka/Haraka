import { after } from 'node:test'
import { ENFORCEMENT_MATRIX } from '../../../../../conformance/sharing/matrix.ts'
import { matrixTests } from '../../../../../conformance/sharing/matrix-kit.ts'
import { postgresSharingHarness } from '../../../../../conformance/sharing/postgres.ts'
import { lazyPostgres } from '../../../../../conformance/store/postgres.ts'

const server = lazyPostgres()
after(() => server.stop())

matrixTests(
  postgresSharingHarness(server.url),
  ENFORCEMENT_MATRIX.filter((r) => !['imap', 'jmap', 'mcp'].includes(r.protocol)),
)
