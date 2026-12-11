import { after, it } from 'node:test'
import { backupTests } from '../../../../../conformance/store/backup-kit.ts'
import { contractTests } from '../../../../../conformance/store/contract.ts'
import { holdTests } from '../../../../../conformance/store/hold-kit.ts'
import { perUserTests } from '../../../../../conformance/store/per-user-kit.ts'
import { runStoreModel } from '../../../../../conformance/store/model.ts'
import { lazyPostgres, postgresHarness } from '../../../../../conformance/store/postgres.ts'
import { upgradeTests } from '../../../../../conformance/store/upgrade-kit.ts'

const server = lazyPostgres()
after(() => server.stop())

const harness = postgresHarness(server.url)
contractTests(harness)
backupTests(harness)
upgradeTests(harness)
perUserTests(harness)
holdTests(harness)

it('store-postgres: random concurrent operations and restarts are explained by the change log', () =>
  runStoreModel(harness, { numRuns: Number(process.env.MODEL_RUNS ?? 30) }))
