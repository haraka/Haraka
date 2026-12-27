import { seed } from '../../../test/admin-ui/support/seed.ts'
import { startA3Suite } from './server.ts'

/** The admin harness' server plus JMAP (to read the mail that arrives) and the webmail, seeded with tenant `acme`. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const suite = await startA3Suite({ jmap: true, webmail: true, mcp: true })
  await seed(suite.url)
  process.env.ADMIN_E2E_URL = suite.url
  process.env.ADMIN_E2E_SUBMISSION = String(suite.smtp.submission)
  process.env.ADMIN_E2E_MX = String(suite.smtp.mx)
  return () => suite.close()
}
