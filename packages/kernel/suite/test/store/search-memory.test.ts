import { createMemorySearchIndex } from '#store'
import { searchIndexTests } from '../../../../../conformance/search/kit.ts'

searchIndexTests({ name: 'memory', create: async () => createMemorySearchIndex() })
