/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const support = '../../test/webmail/support/dev-server.ts'

/**
 * Starts the webmail and the fake JMAP server on an OS-chosen port (tests never bind a fixed port).
 * Workers start after this and inherit the URL; the config reads it into `baseURL`.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const { devServer } = (await import(support)) as {
    devServer: (o: {
      port: number
      count: number
      testHooks: boolean
    }) => Promise<{ url: string; close(): Promise<void> }>
  }
  const server = await devServer({ port: 0, count: 60, testHooks: true })
  process.env.WEBMAIL_E2E_URL = server.url
  return () => server.close()
}
