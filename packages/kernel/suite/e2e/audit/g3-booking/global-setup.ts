/**
 * Starts the real suite (test/webmail/support/suite-server.ts: every service, seeded) on OS-chosen ports. The path is
 * computed so this Playwright program (DOM types) does not type-check the server packages.
 */
const server = '../../../test/webmail/support/suite-server.ts'

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuite } = (await import(server)) as { startSuite: () => Promise<() => Promise<void>> }
  return startSuite()
}
