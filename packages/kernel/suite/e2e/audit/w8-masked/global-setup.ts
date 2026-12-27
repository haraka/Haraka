/** Imported by computed paths so this Playwright program (DOM types) does not type-check the server packages. */
const audit = './server.ts'
const fake = '../../../test/webmail/support/dev-server.ts'

/**
 * Starts the real suite (with its accounts, smarthost and S/MIME files) and the fake JMAP webmail the "server without
 * masked addresses" row needs. Workers inherit the URLs and directories through the environment.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startAuditSuite } = (await import(audit)) as {
    startAuditSuite: () => Promise<{
      base: string
      smtpPort: number
      sinkDir: string
      smimeDir: string
      stop(): Promise<void>
    }>
  }
  const suite = await startAuditSuite()
  const { devServer } = (await import(fake)) as {
    devServer: (o: {
      port: number
      count: number
      testHooks: boolean
    }) => Promise<{ url: string; close(): Promise<void> }>
  }
  const fakeServer = await devServer({ port: 0, count: 5, testHooks: true })
  process.env.AUDIT_SUITE_URL = suite.base
  process.env.AUDIT_FAKE_URL = fakeServer.url
  process.env.AUDIT_SMTP_PORT = String(suite.smtpPort)
  process.env.AUDIT_SINK_DIR = suite.sinkDir
  process.env.AUDIT_SMIME_DIR = suite.smimeDir
  return async () => {
    await fakeServer.close()
    await suite.stop()
  }
}
