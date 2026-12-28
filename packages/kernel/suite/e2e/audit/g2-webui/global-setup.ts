/** Starts the real suite (test/webmail/support/suite-server.ts). */
const server = '../../../test/webmail/support/suite-server.ts'

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuite } = (await import(server)) as { startSuite: () => Promise<() => Promise<void>> }
  return startSuite()
}
