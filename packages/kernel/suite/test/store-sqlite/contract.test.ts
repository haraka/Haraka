import { backupTests } from '../../../../../conformance/store/backup-kit.ts'
import { contractTests } from '../../../../../conformance/store/contract.ts'
import { holdTests } from '../../../../../conformance/store/hold-kit.ts'
import { perUserTests } from '../../../../../conformance/store/per-user-kit.ts'
import { upgradeTests } from '../../../../../conformance/store/upgrade-kit.ts'
import { sqliteHarness } from '../../../../../conformance/store/sqlite.ts'

contractTests(sqliteHarness)
backupTests(sqliteHarness)
upgradeTests(sqliteHarness)
perUserTests(sqliteHarness)
holdTests(sqliteHarness)
