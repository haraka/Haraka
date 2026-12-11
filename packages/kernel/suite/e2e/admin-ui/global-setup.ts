import { seed } from '../../test/admin-ui/support/seed.ts'
import { startSuite } from '../../test/admin-ui/support/server.ts'

/**
 * Starts the real server (s-auth, onboard, SMTP, queue, outbound, the webmail, the admin UI) on OS-chosen ports
 * and seeds a tenant. Workers start after this and inherit the URL and the submission port.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const suite = await startSuite({ port: 0, testHooks: true, webmail: true })
  await seed(suite.url)
  process.env.ADMIN_E2E_URL = suite.url
  process.env.ADMIN_E2E_SUBMISSION = String(suite.smtp.submission)
  return () => suite.close()
}
