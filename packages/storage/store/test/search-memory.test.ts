import { createMemorySearchIndex } from '@haraka/store'
import { searchIndexTests } from '../../../../conformance/search/kit.ts'

searchIndexTests({ name: 'memory', create: async () => createMemorySearchIndex() })
