/**
 * Starts the real suite (test/support/suite-server.ts). It is imported by a computed path so this Playwright program
 * (DOM types) does not type-check the server packages; the root `tsc` checks them with Node types.
 */
const server = '../../../test/webmail/support/suite-server.ts'

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
/** examples/suite's `[bootstrap] operator`. */
export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }

export default async function globalSetup(): Promise<() => Promise<void>> {
  const { startSuite } = (await import(server)) as { startSuite: () => Promise<() => Promise<void>> }
  return startSuite()
}
