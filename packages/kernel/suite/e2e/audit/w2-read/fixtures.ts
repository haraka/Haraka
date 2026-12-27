import { expect, test as base, type Page } from '@playwright/test'

/** Imported by a computed path so this Playwright program (DOM types) does not type-check the server packages. */
const devServerModule = './dev-fake.ts'

export interface Fake {
  readonly url: string
  close(): Promise<void>
}
type StartFake = (options?: FakeOptions) => Promise<Fake>
export interface FakeOptions {
  /** The fake JMAP server's own options (vacation, files, imageProxy: false for a server without the webmail capability). */
  readonly jmap?: { vacation?: boolean; maxDelayedSend?: number; files?: false }
  readonly noImageProxy?: boolean
  readonly webmail?: Record<string, unknown>
  readonly count?: number
}

const startFake = async (options: FakeOptions = {}): Promise<Fake> => {
  const { devServer } = (await import(devServerModule)) as {
    devServer: (o: FakeOptions & { port: number; testHooks: boolean }) => Promise<Fake>
  }
  return devServer({ port: 0, testHooks: true, count: 60, ...options })
}

/** Console errors, page errors and failed requests of a test; `allowed` are the ones the test provokes on purpose. */
export interface Watch {
  readonly seen: string[]
  allow(pattern: RegExp): void
}

function watch(page: Page, w: Watch): void {
  page.on('pageerror', (e) => w.seen.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    // the session probe before sign-in answers 401 once
    const text = m.text()
    // Chromium logs this once for every sandboxed srcdoc frame, also for an empty one: the sandbox doing its job
    if (m.type() === 'error' && !/\b401\b/.test(text) && !/^Blocked script execution in 'about:srcdoc'/.test(text))
      w.seen.push(`console: ${text}`)
  })
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? ''
    // a navigation or a route that cancels a request is not a failure; the event stream ends with its page
    if (/ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Load request cancelled/i.test(why)) return
    if (r.url().includes('/eventsource')) return
    w.seen.push(`requestfailed: ${r.method()} ${r.url()} ${why}`)
  })
}

const base2 = base.extend<{ watch: Watch }>({
  watch: [
    async ({ context }, use) => {
      const allowed: RegExp[] = []
      const w: Watch = { seen: [], allow: (p) => void allowed.push(p) }
      const attach = (p: Page) => watch(p, w)
      for (const p of context.pages()) attach(p)
      context.on('page', attach)
      await use(w)
      const unexpected = w.seen.filter((s) => !allowed.some((a) => a.test(s)))
      expect(unexpected, 'console errors, page errors or failed requests').toEqual([])
    },
    { auto: true },
  ],
})

/** Tests against the webmail on a fake JMAP server of the worker's own (`/__test/*` controls on its address). */
export const fakeTest = base2.extend<{ startFake: StartFake }, { fake: Fake }>({
  // a route sees no request a service worker makes, in WebKit as in the repo's own phone specs
  serviceWorkers: async ({ browserName }, use) => use(browserName === 'webkit' ? 'block' : 'allow'),
  fake: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function uses from its first parameter
    async ({}, use) => {
      const fake = await startFake()
      await use(fake)
      await fake.close()
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ fake }, use) => use(fake.url),
  startFake: async ({ page }, use) => {
    const started: Fake[] = []
    await use(async (options) => {
      const f = await startFake(options)
      started.push(f)
      return f
    })
    // the page has event streams and polls open to these servers
    await page.goto('about:blank')
    for (const f of started) await f.close()
  },
})

/** Tests against the real suite that global-setup started. */
export const suiteTest = base2.extend({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function uses from its first parameter
  baseURL: async ({}, use) => use(process.env.W2_SUITE_URL),
  // WebKit gets its session cookie by hand (suiteLogin), through routes a service worker would bypass
  serviceWorkers: async ({ browserName }, use) => use(browserName === 'webkit' ? 'block' : 'allow'),
})

/** The same suite configured to send at once (`undo_send=0`). */
export const instantTest = base2.extend({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function uses from its first parameter
  baseURL: async ({}, use) => use(process.env.W2_SUITE0_URL),
  serviceWorkers: async ({ browserName }, use) => use(browserName === 'webkit' ? 'block' : 'allow'),
})

/**
 * Marks the test as failing for a product bug, so the run stays green and goes red when the bug is fixed.
 * `W2_RAW_BUGS=1` runs the same test as an ordinary one, to read the failure itself.
 */
export function knownBug(description: string): void {
  base2.fail(process.env.W2_RAW_BUGS === undefined, description)
}

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w2-read'

/** The screenshot a bug report points at. */
export async function evidence(page: Page, bug: string): Promise<void> {
  await page.screenshot({ path: `${EVIDENCE}/${bug}.png` })
}

export { expect }
