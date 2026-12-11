import { it } from 'node:test'
import { runStoreModel } from '../../../../../conformance/store/model.ts'
import { sqliteHarness } from '../../../../../conformance/store/sqlite.ts'

it('store-sqlite: random concurrent operations and restarts are explained by the change log', () =>
  runStoreModel(sqliteHarness, { numRuns: 30 }))
