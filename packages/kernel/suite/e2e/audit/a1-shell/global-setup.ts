import { seed } from '../../../test/admin-ui/support/seed.ts'
import { startSuite } from '../../../test/admin-ui/support/server.ts'

/** The real server (auth, onboard, SMTP, outbound, webmail, admin UI) on OS-chosen ports, with the seed tenant. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const suite = await startSuite({ port: 0, testHooks: true, webmail: true })
  await seed(suite.url)
  process.env.ADMIN_E2E_URL = suite.url
  process.env.ADMIN_E2E_SUBMISSION = String(suite.smtp.submission)
  return () => suite.close()
}
