/**
 * Starts two servers for the notification and delegation audit: the real suite (push endpoints over plain http to
 * 127.0.0.0/8 allowed, so a loopback push service can stand in for a browser vendor's) and the fake JMAP webmail.
 * Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages.
 */
const suiteServer = '../../../test/webmail/support/suite-server.ts'
const fakeServer = '../../../test/webmail/support/dev-server.ts'

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuiteServer } = (await import(suiteServer)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<{ base: string; stop(): Promise<void> }>
  }
  const { devServer } = (await import(fakeServer)) as {
    devServer: (o: {
      port: number
      count: number
      testHooks: boolean
    }) => Promise<{ url: string; close(): Promise<void> }>
  }
  const suite = await startSuiteServer({
    'jmap.ini': '[booking]\nper_ip=0\n[push]\nallow_http_push=true\nallow=127.0.0.0/8\n',
  })
  const fake = await devServer({ port: 0, count: 60, testHooks: true })
  process.env.WEBMAIL_SUITE_URL = suite.base
  process.env.WEBMAIL_E2E_URL = fake.url
  return async () => {
    await fake.close()
    await suite.stop()
  }
}
