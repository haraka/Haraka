import { createMemoryShareIndex } from '#store'
import { shareIndexTests } from '../../../../../conformance/sharing/index-kit.ts'
import { sharingTests } from '../../../../../conformance/sharing/invariants-kit.ts'
import { matrixTests } from '../../../../../conformance/sharing/matrix-kit.ts'
import { memorySharingHarness } from '../../../../../conformance/sharing/world.ts'

matrixTests(memorySharingHarness)

shareIndexTests('memory', async () => ({ index: createMemoryShareIndex(), destroy: async () => {} }))
sharingTests(memorySharingHarness)
