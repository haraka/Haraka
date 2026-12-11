import { seed, TENANT_ADMIN, USER } from './seed.ts'
import { OPERATOR, startSuite } from './server.ts'

/**
 * `npm run dev -w haraka-suite/admin-ui`: the real server with the admin UI at /admin, seeded with a tenant, a tenant admin
 * and a user. Data lives in a temp dir removed on exit (Ctrl-C).
 */
if (import.meta.main) {
  const i = process.argv.indexOf('--port')
  const port = i === -1 ? 31500 : Number(process.argv[i + 1])
  const suite = await startSuite({ port, testHooks: process.argv.includes('--test-hooks') })
  await seed(suite.url)
  const stop = async () => {
    await suite.close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.stdout.write(
    [
      `admin UI on ${suite.url}/admin/`,
      `  operator      ${OPERATOR.username} / ${OPERATOR.password}`,
      `  tenant admin  ${TENANT_ADMIN.username} / ${TENANT_ADMIN.password}`,
      `  user          ${USER.username} / ${USER.password}`,
      `  SMTP mx 127.0.0.1:${suite.smtp.mx}, submission 127.0.0.1:${suite.smtp.submission} (AUTH PLAIN without TLS)`,
      '',
    ].join('\n'),
  )
}
