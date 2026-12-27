/** Imported by computed paths so this Playwright program (DOM types) does not type-check the server packages. */
const suiteServer = '../../../test/webmail/support/suite-server.ts'
const fakeServer = '../../../test/webmail/support/dev-server.ts'

/**
 * Two servers on OS-chosen ports: the real suite (`WEBMAIL_SUITE_URL`, seeded, with the grants API, S/MIME and the
 * admin UI) and the fake JMAP webmail (`WEBMAIL_E2E_URL`, no S/MIME, no grants API).
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuite } = (await import(suiteServer)) as { startSuite: () => Promise<() => Promise<void>> }
  const { devServer } = (await import(fakeServer)) as {
    devServer: (o: {
      port: number
      count: number
      testHooks: boolean
    }) => Promise<{ url: string; close(): Promise<void> }>
  }
  const stopSuite = await startSuite()
  try {
    const fake = await devServer({ port: 0, count: 60, testHooks: true })
    process.env.WEBMAIL_E2E_URL = fake.url
    return async () => {
      await fake.close()
      await stopSuite()
    }
  } catch (err) {
    await stopSuite()
    throw err
  }
}
