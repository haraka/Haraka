/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const server = '../../../test/webmail/support/suite-server.ts'

interface Suite {
  base: string
  stop(): Promise<void>
}

/**
 * Two real suites, unseeded: every test makes the mail it needs, under a subject of its own. W2_SUITE_URL keeps the
 * default undo window of 10 s; W2_SUITE0_URL sends at once (`undo_send=0`), for tests that need a message to arrive.
 */
type MailSuiteModule = typeof import('./mail-suite.ts')

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuiteServer } = (await import(server)) as {
    startSuiteServer: (files?: Record<string, string>) => Promise<Suite>
  }
  const { startMailSuite } = (await import('./mail-suite.ts')) as MailSuiteModule
  const [a, b, send, drop] = await Promise.all([
    startSuiteServer(),
    startSuiteServer({ 'webmail.ini': '[main]\nundo_send=0\n' }),
    startMailSuite('send'),
    startMailSuite(),
  ])
  process.env.W2_SUITE_URL = a.base
  process.env.W2_SUITE0_URL = b.base
  process.env.W2_MAIL_SEND = JSON.stringify({ base: send.base, smtp: send.smtpPort, queue: send.queueUrl })
  process.env.W2_MAIL_DROP = JSON.stringify({ base: drop.base, smtp: drop.smtpPort, queue: drop.queueUrl })
  return async () => {
    await Promise.all([a.stop(), b.stop(), send.stop(), drop.stop()])
  }
}
