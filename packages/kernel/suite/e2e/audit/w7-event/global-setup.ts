/**
 * Starts the real suite (test/webmail/support/suite-server.ts), unseeded: these specs make their own events. JMAP also
 * allows push endpoints on plain http at loopback, so the server's own Web Push payloads can be read by a test.
 * Imported by a computed path so this Playwright program does not type-check the server packages.
 */
const server = '../../../test/webmail/support/suite-server.ts'

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuiteServer } = (await import(server)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<{ base: string; stop(): Promise<void> }>
  }
  const suite = await startSuiteServer({
    'jmap.ini': '[booking]\nper_ip=0\n\n[push]\nallow_http_push=true\nallow=127.0.0.0/8\n',
  })
  process.env.WEBMAIL_SUITE_URL = suite.base
  return suite.stop
}
