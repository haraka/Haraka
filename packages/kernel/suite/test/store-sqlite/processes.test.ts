import { backupTests } from '../../../../../conformance/store/backup-kit.ts'
import { contractTests } from '../../../../../conformance/store/contract.ts'
import { holdTests } from '../../../../../conformance/store/hold-kit.ts'
import { perUserTests } from '../../../../../conformance/store/per-user-kit.ts'
import { sqliteProcessHarness } from '../../../../../conformance/store/sqlite-processes.ts'

contractTests(sqliteProcessHarness)
backupTests(sqliteProcessHarness)
perUserTests(sqliteProcessHarness)
holdTests(sqliteProcessHarness)
