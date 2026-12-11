import { backupTests } from '../../../../../conformance/store/backup-kit.ts'
import { contractTests } from '../../../../../conformance/store/contract.ts'
import { groupwareHoldTests, holdTests } from '../../../../../conformance/store/hold-kit.ts'
import { memoryGroupwareHarness } from '../../../../../conformance/store/groupware-memory.ts'
import { memoryHarness } from '../../../../../conformance/store/memory.ts'
import { perUserTests } from '../../../../../conformance/store/per-user-kit.ts'

contractTests(memoryHarness)
backupTests(memoryHarness)
perUserTests(memoryHarness)
holdTests(memoryHarness)
groupwareHoldTests(memoryGroupwareHarness)
