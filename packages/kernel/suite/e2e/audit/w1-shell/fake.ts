import { test as base } from '@playwright/test'
import { suiteState } from './kit.ts'

/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const support = '../../../test/webmail/support/dev-server.ts'

interface FakeServer {
  readonly url: string
  close(): Promise<void>
}
interface DevServerModule {
  devServer(o: {
    port: number
    count: number
    testHooks: boolean
    webmail?: Record<string, unknown>
  }): Promise<FakeServer>
}

/**
 * Starts this file's own webmail with the fake JMAP server (as `e2e/webmail/global-setup.ts` does for the whole run) before
 * its tests and stops it after. Reset it between tests with `reset(request)` of `e2e/webmail/support.ts`.
 * `webmail` overrides `webmail.ini [main]` (for example `{ auth: 'basic' }`).
 */
export function useFake(options: { count?: number; webmail?: Record<string, unknown> } = {}): { readonly url: string } {
  let server: FakeServer | undefined
  base.beforeAll(async () => {
    const { devServer } = (await import(support)) as DevServerModule
    server = await devServer({
      port: 0,
      count: options.count ?? 60,
      testHooks: true,
      ...(options.webmail ? { webmail: options.webmail } : {}),
    })
    suiteState.base = server.url
  })
  base.afterAll(async () => {
    suiteState.base = ''
    await server?.close()
    server = undefined
  })
  return {
    get url() {
      if (server === undefined) throw new Error('the fake server is not started')
      return server.url
    },
  }
}
