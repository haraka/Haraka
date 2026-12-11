import { it } from 'node:test'
import { runStoreModel } from '../../../../../conformance/store/model.ts'
import { memoryHarness } from '../../../../../conformance/store/memory.ts'

it('memory driver: random concurrent operations are explained by the change log', () => runStoreModel(memoryHarness))
