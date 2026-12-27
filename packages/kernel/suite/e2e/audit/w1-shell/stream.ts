import { test as base } from '@playwright/test'
import { suiteState } from './kit.ts'

/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const support = '../../../test/webmail/support/dev-server.ts'

interface FakeHandle {
  /** The push streams the fake holds open. */
  readonly openStreams: number
  /** Ends every push stream; the fake keeps answering requests. */
  close(): void
}
interface Server {
  readonly url: string
  fake(): FakeHandle
  close(): Promise<void>
}

/** Like `useFake()`, and gives the test the fake itself, to end its push streams. */
export function useFakeHandle(): { fake(): FakeHandle } {
  let server: Server | undefined
  base.beforeAll(async () => {
    const mod = (await import(support)) as {
      devServer(o: { port: number; count: number; testHooks: boolean }): Promise<Server>
    }
    server = await mod.devServer({ port: 0, count: 60, testHooks: true })
    suiteState.base = server.url
  })
  base.afterAll(async () => {
    suiteState.base = ''
    await server?.close()
    server = undefined
  })
  return {
    fake() {
      if (server === undefined) throw new Error('the fake server is not started')
      return server.fake()
    },
  }
}
