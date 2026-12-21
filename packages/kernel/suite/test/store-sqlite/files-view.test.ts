import { filesViewTests } from '../../../../../conformance/sharing/files-kit.ts'
import { sqliteSharingHarness } from '../../../../../conformance/sharing/world.ts'
import { withFiles } from '../../../../../conformance/store/files-sharing.ts'

filesViewTests(withFiles(sqliteSharingHarness))
