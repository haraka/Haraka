import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, type Page, test as base } from '@playwright/test'
import { ApiClient } from '../../../src/admin-ui/api.ts'
import { AuthClient } from '../../../src/admin-ui/auth.ts'
import { BansApi, DirectoryApi, MeApi } from '../../../src/admin-ui/directory.ts'
import { OnboardApi } from '../../../src/admin-ui/onboard.ts'
import { ServerApi } from '../../../src/admin-ui/server-api.ts'
import { TodoApi } from '../../../src/admin-ui/todo.ts'
import { cookieFetch } from '../../../test/admin-ui/support/http.ts'
import { seed } from '../../../test/admin-ui/support/seed.ts'
import { type Suite, type SuiteOptions, startSuite } from './server.ts'

export {
  assertWcagContrast,
  newUser,
  nav,
  OPERATOR,
  operatorApi,
  publish,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  USER,
  withFrozenClock,
} from '../../admin-ui/support.ts'

/**
 * Console errors, page errors and failed requests of one page. A test that provokes a failure on purpose lists the
 * message with `allow`; every other entry fails the test when it ends.
 */
export interface Watch {
  readonly errors: string[]
  allow(...patterns: RegExp[]): void
}

export function watchPage(page: Page): Watch {
  const allowed: RegExp[] = []
  const errors: string[] = []
  const add = (m: string) => {
    if (!allowed.some((p) => p.test(m))) errors.push(m)
  }
  page.on('pageerror', (e) => add(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() !== 'error') return
    // every signed-out page load probes the session and logs its 401 (observation a1-shell-O1)
    if (/status of 401/.test(m.text()) && m.location().url.endsWith('/auth/session')) return
    add(`console: ${m.text()} ${m.location().url}`)
  })
  page.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? ''
    // a navigation or a closing page cancels what is still loading
    if (!why.includes('ERR_ABORTED') && !why.includes('NS_BINDING_ABORTED') && !why.includes('cancelled'))
      add(`requestfailed: ${r.method()} ${r.url()} ${why}`)
  })
  return {
    errors,
    allow: (...p) => {
      allowed.push(...p)
    },
  }
}

/** `test` with a `watch` fixture: any unexpected console error, page error or failed request fails the test. */
export const test = base.extend<{ watch: Watch }>({
  watch: async ({ page }, use) => {
    const watch = watchPage(page)
    await use(watch)
    expect(watch.errors, 'console errors, page errors and failed requests').toEqual([])
  },
})
export { expect }

/** A second server for the rows that need another composition (JMAP, no webmail, an empty assets dir, ...). */
export async function startExtra(opts: SuiteOptions = {}): Promise<Suite> {
  const suite = await startSuite({ port: 0, testHooks: true, ...opts })
  await seed(suite.url)
  return suite
}

export const expectHome = (page: Page, heading: string) =>
  expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible()

/** `A1_EVIDENCE_DIR=<dir>` saves a screenshot named after the bug, for the audit report. */
export async function evidence(page: Page, bug: string): Promise<void> {
  const dir = process.env.A1_EVIDENCE_DIR
  if (dir) await page.screenshot({ path: `${dir}/${bug}.png`, fullPage: true })
}

export interface Clients {
  readonly auth: AuthClient
  readonly api: ApiClient
  readonly directory: DirectoryApi
  readonly bans: BansApi
  readonly onboard: OnboardApi
  readonly server: ServerApi
  readonly todo: TodoApi
  readonly me: MeApi
  /** `fetch` with the session cookie, for the raw response. */
  readonly fetch: ReturnType<typeof cookieFetch>
}

/** The admin API signed in as `who` through the sign-in endpoint, for set-up and for reading what the server stored. */
export async function clientsOf(
  who: { username: string; password: string },
  base = process.env.ADMIN_E2E_URL as string,
): Promise<Clients> {
  const f = cookieFetch(base)
  const auth = new AuthClient(`${base}/auth`, f)
  await auth.login(who)
  const api = new ApiClient({ base: `${base}/api/v1`, csrf: auth.csrf, fetch: f })
  return {
    auth,
    api,
    directory: new DirectoryApi(api),
    bans: new BansApi(api),
    onboard: new OnboardApi(api),
    server: new ServerApi(api),
    todo: new TodoApi(api),
    me: new MeApi(api),
    fetch: f,
  }
}

/** A mail that outbound defers (the test zone fails DNS under defer.test), so the queue holds an item of this sender. */
export async function queueOne(sender: { name: string; password: string }): Promise<string> {
  const { sendMail } = await import('../../../test/admin-ui/support/smtp.ts')
  const rcpt = `rcpt@${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}.defer.test`
  await sendMail({
    port: Number(process.env.ADMIN_E2E_SUBMISSION),
    from: sender.name,
    to: [rcpt],
    auth: { username: sender.name, password: sender.password },
  })
  return rcpt
}

/**
 * The server over HTTPS with a certificate made for the run, for WebKit: it keeps the Secure `__Host-` session cookie
 * only from an HTTPS page, so the iPhone project cannot sign in to the plain-HTTP suite server. The bootstrap operator
 * is the only account; the server is the test's own, so changing its password harms nobody.
 */
export async function startTls(): Promise<{ url: string; close(): Promise<void> }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a1-shell-tls-'))
  const key = path.join(dir, 'key.pem')
  const cert = path.join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  const suite = await startSuite({
    port: 0,
    testHooks: true,
    webmail: true,
    extra: {
      http: { main: { tls: true } },
      tls: { main: { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') } },
    },
  })
  return {
    url: suite.url.replace(/^http:/, 'https:'),
    close: async () => {
      await suite.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}
